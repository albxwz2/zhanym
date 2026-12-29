/*
 * gfx.js — музейдің сапа жүйесі (Three.js r128)
 *   1) bakeTex      — PBR текстуралар (паркет, сылақ, мәрмәр, металл, мата) GPU-да шейдермен бір рет салынады
 *   2) bakeLight    — жұмсақ көлеңкелер: ~100 жарық үлгісі бір жарық картасына (lightmap) жүктелу кезінде пісіріледі.
 *                     Ойын кезінде ол — бір ғана текстура оқу, сондықтан FPS-ке әсері жоқ дерлік
 *   3) mergeStatic  — қозғалмайтын мештерді материал бойынша біріктіреді (draw call азаяды)
 *   4) Pipeline     — HDR кадр → бір ғана соңғы өту: паркеттегі шағылыс (raymarching/SSR), проектордың
 *                     көлемді сәулесі (raymarching), түс түзету (color grade), өткірлік, dither
 */
(function (global) {
'use strict';
const FSV = 'varying vec2 vUv;void main(){vUv=uv;gl_Position=vec4(position.xy,0.,1.);}';
const NOISE = `
float h1(vec2 p){vec3 q=fract(vec3(p.xyx)*.1031);q+=dot(q,q.yzx+33.33);return fract((q.x+q.y)*q.z);}
float vn(vec2 p,vec2 per){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);
  vec2 a=mod(i,per),b=mod(i+1.,per);
  return mix(mix(h1(a),h1(vec2(b.x,a.y)),f.x),mix(h1(vec2(a.x,b.y)),h1(b),f.x),f.y);}
float fbm(vec2 p,vec2 per){float s=0.,a=.5;for(int i=0;i<5;i++){s+=a*vn(p,per);p*=2.;per*=2.;a*=.5;}return s;}
`;
// әр материалдың биіктігі H(uv), түсі ALB(uv), кедір-бұдырлығы RGH(uv)
const MATS = {
  // шевронды жаңғақ паркет: 4 баған × 16 тақтай, текстура 1.8×1.8 м
  parquet: `
vec4 plank(vec2 uv){ // x: тақтай бойымен (м), y: тақтай көлденеңі 0..1, z: id, w: жікке дейінгі қашықтық (м)
  float c=uv.x*4.,col=floor(c),fx=fract(c),dir=mod(col,2.)<.5?1.:-1.;
  float v=(uv.y*1.8+dir*(fx-.5)*.45)/.1125,row=mod(floor(v),16.),t=fract(v);
  float id=h1(vec2(col*7.+3.,row*13.+1.));
  float e=min(min(t,1.-t)*.0795,min(fx,1.-fx)*.45);
  return vec4(fx*.45*1.414+id*37.,t,id,e);}
float grain(vec4 p){vec2 q=vec2(p.x*2.2,p.y*3.+p.z*91.);float w=fbm(q,vec2(4096.));
  float rings=.5+.5*sin((p.y*5.+w*7.+p.z*20.)*3.1416);
  float fine=vn(vec2(p.x*9.,p.y*46.+p.z*77.),vec2(4096.)),pores=smoothstep(.72,.95,vn(vec2(p.x*22.,p.y*90.+p.z*31.),vec2(8192.)));
  return clamp(rings*.42+fine*.38+w*.3-pores*.3,0.,1.);}
float H(vec2 uv){vec4 p=plank(uv);return smoothstep(0.,.0032,p.w)*.0012+grain(p)*.00010+p.y*(p.z-.5)*.0011+(fract(p.z*17.)-.5)*(p.x-p.z*37.)*.0016;}
vec3 ALB(vec2 uv){vec4 p=plank(uv);float g=grain(p),k=fract(p.z*7.31);
  vec3 a=mix(vec3(.058,.024,.012),vec3(.150,.066,.030),g);
  a*=mix(.62,1.32,k);a=mix(a,a*vec3(1.12,.93,.80),fract(p.z*3.7));
  return a*mix(.22,1.,smoothstep(.0004,.0026,p.w));}
float RGH(vec2 uv){vec4 p=plank(uv);float g=grain(p);
  float r=.33+.10*(1.-g)+.08*fract(p.z*5.1)+.08*smoothstep(.45,.75,fbm(uv*5.,vec2(5.)));
  return mix(.85,r,smoothstep(0.,.0022,p.w));}`,
  // венециялық сылақ: түсі біркелкі, жарықта ғана көрінетін жұқа қалақ іздері; 3×3 м
  plaster: `
float H(vec2 uv){vec2 w=vec2(fbm(uv*6.,vec2(6.)),fbm(uv*6.+.5,vec2(6.)))*.55;
  float a=fbm(uv*vec2(9.,14.)+w*3.,vec2(9.,14.));return a*.0060+fbm(uv*60.,vec2(60.))*.0010;}
vec3 ALB(vec2 uv){float a=fbm(uv*7.,vec2(7.)),b=fbm(uv*28.,vec2(28.));return vec3(.955+.035*a+.02*(b-.5));}
float RGH(vec2 uv){float a=fbm(uv*8.,vec2(8.));return .60+.36*a;}`,
  marble: `
float vein(vec2 uv,float s,float k){vec2 w=vec2(fbm(uv*s,vec2(s)),fbm(uv*s+.37,vec2(s)));
  float v=fbm(uv*s+w*2.6+k,vec2(s));return pow(1.-abs(v*2.-.97),14.);}
float H(vec2 uv){return fbm(uv*40.,vec2(40.))*.0002;}
vec3 ALB(vec2 uv){float a=vein(uv,3.,0.),b=vein(uv,6.,3.);vec3 c=mix(vec3(.80,.775,.735),vec3(.72,.70,.67),fbm(uv*4.,vec2(4.)));
  c=mix(c,vec3(.40,.37,.34),a*.62);return mix(c,vec3(.62,.50,.33),b*.34);}
float RGH(vec2 uv){return .17+.16*fbm(uv*9.,vec2(9.));}`,
  // ескірген алтын/жез: саусақ іздері мен жұқа сызаттар; 0.5×0.5 м
  metal: `
float H(vec2 uv){return vn(uv*vec2(8.,240.),vec2(8.,240.))*.00005+fbm(uv*12.,vec2(12.))*.0007;}
vec3 ALB(vec2 uv){return vec3(.96+.05*fbm(uv*7.,vec2(7.)));}
float RGH(vec2 uv){float a=fbm(uv*6.,vec2(6.)),s=vn(uv*vec2(6.,200.),vec2(6.,200.));return clamp(.68+.32*a+.12*(s-.5),0.,1.);}`,
  // барқыт тоқымасы; 0.4×0.4 м
  fabric: `
float H(vec2 uv){return (vn(uv*vec2(150.,60.),vec2(150.,60.))+.6*fbm(uv*18.,vec2(18.)))*.0011;}
vec3 ALB(vec2 uv){return vec3(.72+.34*fbm(uv*vec2(22.,9.),vec2(22.,9.))+.16*vn(uv*vec2(140.,70.),vec2(140.,70.)));}
float RGH(vec2 uv){return .85+.15*vn(uv*60.,vec2(60.));}`
};
global.createGfx = function (THREE, renderer, mobile) {
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2)); quad.frustumCulled = false;
  const qs = new THREE.Scene(); qs.add(quad); const qc = new THREE.Camera();
  function pass(mat, rt) { const p = renderer.getRenderTarget(); quad.material = mat; renderer.setRenderTarget(rt); renderer.render(qs, qc); renderer.setRenderTarget(p); }
  const aniso = Math.min(renderer.capabilities.getMaxAnisotropy(), mobile ? 8 : 16);

  // ---- 1) PBR текстуралар ----
  function bakeTex(kind, size, metres) { // → {map, normalMap, roughnessMap}
    const out = {};
    [['map', 'gl_FragColor=vec4(pow(clamp(ALB(vUv),0.,1.),vec3(1./2.2)),1.);'],
     ['normalMap', 'float e=1./SZ,h=H(vUv);vec3 n=normalize(vec3((h-H(vUv+vec2(e,0.)))/(e*M),(h-H(vUv+vec2(0.,e)))/(e*M),1.));gl_FragColor=vec4(n*.5+.5,1.);'],
     ['roughnessMap', 'float r=RGH(vUv);gl_FragColor=vec4(1.,r,0.,1.);']].forEach(([k, body]) => {
      const s = k === 'roughnessMap' ? size / 2 : size;
      const rt = new THREE.WebGLRenderTarget(s, s, { generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter, wrapS: THREE.RepeatWrapping, wrapT: THREE.RepeatWrapping, anisotropy: aniso, depthBuffer: false, stencilBuffer: false });
      const m = new THREE.ShaderMaterial({ vertexShader: FSV, fragmentShader: 'varying vec2 vUv;\n#define SZ ' + s.toFixed(1) + '\n#define M ' + metres.toFixed(3) + '\n' + NOISE + MATS[kind] + 'void main(){' + body + '}', depthTest: false, depthWrite: false, toneMapped: false });
      pass(m, rt); m.dispose();
      if (k === 'map') rt.texture.encoding = THREE.sRGBEncoding;
      out[k] = rt.texture;
    });
    return out;
  }

  // ---- 2) жарық картасы ----
  const LM = mobile ? 1024 : 2048, D = 72; // D: 2048-дегі тығыздық, px/м
  const lmRT = [0, 1].map(() => new THREE.WebGLRenderTarget(LM, LM, { type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false, depthBuffer: false, stencilBuffer: false }));
  // аймақ: [x,y] атластағы бұрыш (2048 торында); u,v метрмен
  const atlasUV = (reg, u, v) => [(reg[0] + u * D) / 2048, (reg[1] + v * D) / 2048];
  async function bakeLight(casters, receivers, samples, yieldFn) {
    const DS = mobile ? 512 : 1024;
    const depthRT = new THREE.WebGLRenderTarget(DS, DS, { type: THREE.HalfFloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false });
    const cam = new THREE.PerspectiveCamera(100, 1, .04, 30);
    const dMat = new THREE.ShaderMaterial({ side: THREE.DoubleSide, uniforms: { L: { value: new THREE.Vector3() } },
      vertexShader: 'varying vec3 w;void main(){w=position;gl_Position=projectionMatrix*viewMatrix*vec4(position,1.);}',
      fragmentShader: 'uniform vec3 L;varying vec3 w;void main(){gl_FragColor=vec4(distance(w,L),0.,0.,1.);}' });
    const cs = new THREE.Scene(), cm = new THREE.Mesh(casters, dMat); cm.frustumCulled = false; cs.add(cm);
    const rMat = new THREE.ShaderMaterial({ side: THREE.DoubleSide, depthTest: false, depthWrite: false, transparent: true, blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor,
      uniforms: { L: dMat.uniforms.L, VP: { value: new THREE.Matrix4() }, dir: { value: new THREE.Vector3() }, col: { value: new THREE.Vector3() }, cone: { value: new THREE.Vector4() }, dm: { value: depthRT.texture }, sz: { value: DS } },
      vertexShader: 'attribute vec2 uv2;varying vec3 w,n;void main(){w=position;n=normal;gl_Position=vec4(uv2*2.-1.,0.,1.);}',
      fragmentShader: `uniform vec3 L,dir,col;uniform vec4 cone;uniform mat4 VP;uniform sampler2D dm;uniform float sz;varying vec3 w,n;
        void main(){vec3 N=normalize(n),P=w+N*.022,l=L-P;float d=length(l);l/=d;
          float c=dot(-l,dir),k=pow(max(c,0.),cone.z)*smoothstep(cone.x,cone.y,c)*max(dot(N,l),0.)/(d*d+cone.w);
          float vis=0.;
          if(k>0.){vec4 q=VP*vec4(P,1.);vec2 uv=q.xy/q.w*.5+.5;
            float a=6.2832*fract(52.9829189*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))));vec2 r=vec2(cos(a),sin(a))*1.6/sz;
            vis=(step(d-.03,texture2D(dm,uv).r)+step(d-.03,texture2D(dm,uv+r).r)+step(d-.03,texture2D(dm,uv-r).r)+step(d-.03,texture2D(dm,uv+vec2(-r.y,r.x)).r)+step(d-.03,texture2D(dm,uv+vec2(r.y,-r.x)).r))*.2;}
          gl_FragColor=vec4(col*k*vis,1.);}` });
    const rs = new THREE.Scene(), rm = new THREE.Mesh(receivers, rMat); rm.frustumCulled = false; rs.add(rm);
    const cc = renderer.getClearColor(new THREE.Color()).clone(), ca = renderer.getClearAlpha(), ac = renderer.autoClear;
    renderer.setClearColor(0x000000, 0); renderer.setRenderTarget(lmRT[0]); renderer.clear();
    const target = new THREE.Vector3(), m4 = new THREE.Matrix4();
    let n = 0;
    for (const s of samples) { // {p:[x,y,z], d:[dir], fov, inner, outer (градус), pow, col:[r,g,b]}
      cam.position.set(...s.p); const dv = new THREE.Vector3(...s.d).normalize();
      cam.up.set(0, 1, 0); if (Math.abs(dv.y) > .95) cam.up.set(0, 0, 1);
      cam.lookAt(target.copy(cam.position).add(dv)); cam.fov = s.fov; cam.updateProjectionMatrix(); cam.updateMatrixWorld(); cam.matrixWorldInverse.copy(cam.matrixWorld).invert();
      dMat.uniforms.L.value.copy(cam.position); rMat.uniforms.dir.value.copy(dv); rMat.uniforms.col.value.set(...s.col);
      rMat.uniforms.cone.value.set(Math.cos(s.outer * Math.PI / 180), Math.cos(s.inner * Math.PI / 180), s.pow, .05);
      rMat.uniforms.VP.value.copy(m4.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
      renderer.autoClear = true; renderer.setClearColor(0xffffff, 1); // бос жер — «алыс» (төменде 1 → 1e3)
      dMat.visible = true; renderer.setRenderTarget(depthRT); renderer.setClearColor(new THREE.Color(1e3, 0, 0), 1); renderer.clear(); renderer.autoClear = false; renderer.render(cs, cam);
      renderer.setRenderTarget(lmRT[0]); renderer.render(rs, cam);
      if (++n % 12 === 0 && yieldFn) { renderer.setRenderTarget(null); await yieldFn(); }
    }
    renderer.setRenderTarget(null); renderer.setClearColor(cc, ca); renderer.autoClear = ac;
    // шет пиксельдерді кеңейту + жеңіл жұмсарту (аймақ сыртына шықпайды: alpha=0)
    const f = new THREE.ShaderMaterial({ vertexShader: FSV, depthTest: false, depthWrite: false, uniforms: { t: { value: null }, px: { value: 1 / LM } },
      fragmentShader: 'uniform sampler2D t;uniform float px;varying vec2 vUv;void main(){vec4 s=vec4(0.);for(int y=-1;y<=1;y++)for(int x=-1;x<=1;x++){vec4 c=texture2D(t,vUv+vec2(float(x),float(y))*px);float w=c.a>0.?(x==0&&y==0?4.:(x==0||y==0?2.:1.)):0.;s+=vec4(c.rgb,1.)*w;}gl_FragColor=s.a>0.?vec4(s.rgb/s.a,1.):vec4(0.);}' });
    for (let i = 0; i < 4; i++) { f.uniforms.t.value = lmRT[i % 2].texture; pass(f, lmRT[1 - i % 2]); }
    f.dispose(); dMat.dispose(); rMat.dispose(); depthRT.dispose(); casters.dispose(); receivers.dispose();
    lmRT[1].dispose();
    return lmRT[0].texture;
  }

  // ---- 3) геометрия біріктіру ----
  function boxUV(g, k) { // UV координаттар нақты метрмен (metal/мата өрнегі созылмасын)
    const p = g.attributes.position, n = g.attributes.normal, uv = new Float32Array(p.count * 2);
    for (let i = 0; i < p.count; i++) { const x = Math.abs(n.getX(i)), y = Math.abs(n.getY(i)), z = Math.abs(n.getZ(i));
      const a = x > y && x > z ? [p.getZ(i), p.getY(i)] : y > z ? [p.getX(i), p.getZ(i)] : [p.getX(i), p.getY(i)]; uv[i * 2] = a[0] * k; uv[i * 2 + 1] = a[1] * k; }
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  }
  function mergeGeos(list, attrs) { // list: [geometry (әлем координатасында)]
    let nv = 0, ni = 0; list.forEach(g => { nv += g.attributes.position.count; ni += g.index ? g.index.count : g.attributes.position.count; });
    const out = new THREE.BufferGeometry(), idx = new Uint32Array(ni), size = { position: 3, normal: 3, uv: 2, uv2: 2 };
    const arr = {}; attrs.forEach(a => arr[a] = new Float32Array(nv * size[a]));
    let vo = 0, io = 0;
    list.forEach(g => { const c = g.attributes.position.count;
      attrs.forEach(a => { const s = g.attributes[a], k = size[a]; if (!s) return; if (!s.isInterleavedBufferAttribute && s.itemSize === k && s.array instanceof Float32Array) arr[a].set(s.array.subarray(0, c * k), vo * k); else for (let i = 0; i < c; i++) { arr[a][(vo + i) * k] = s.getX(i); arr[a][(vo + i) * k + 1] = s.getY(i); if (k > 2) arr[a][(vo + i) * k + 2] = s.getZ(i); } });
      if (g.index) { const gi = g.index.array; for (let i = 0; i < gi.length; i++) idx[io++] = gi[i] + vo; } else for (let i = 0; i < c; i++) idx[io++] = i + vo;
      vo += c; });
    attrs.forEach(a => out.setAttribute(a, new THREE.BufferAttribute(arr[a], size[a]))); out.setIndex(new THREE.BufferAttribute(idx, 1)); return out;
  }
  const isDyn = o => { for (let q = o; q; q = q.parent) if (q.userData.dyn || q.visible === false) return true; return false; };
  const matKey = m => m.userData.own ? m.uuid : [m.type, m.color && m.color.getHex(), m.roughness, m.metalness, m.emissive && m.emissive.getHex(), m.emissiveIntensity, m.envMapIntensity, m.side, m.toneMapped, m.fog, m.map && m.map.uuid, m.normalMap && m.normalMap.uuid, m.roughnessMap && m.roughnessMap.uuid, m.bumpMap && m.bumpMap.uuid, m.onBeforeCompile && m.userData.patch].join('|');
  const baked = o => { const g = o.geometry.clone(); g.applyMatrix4(o.matrixWorld); if (o.matrixWorld.determinant() < 0) { const ix = g.index; if (ix) for (let i = 0; i < ix.count; i += 3) { const t = ix.getX(i); ix.setX(i, ix.getX(i + 2)); ix.setX(i + 2, t); } } return g; };
  function mergeStatic(scene) {
    scene.updateMatrixWorld(true); const groups = {};
    scene.traverse(o => { const m = o.material;
      if (!o.isMesh || o.isInstancedMesh || o.isSkinnedMesh || Array.isArray(m) || !m || m.transparent || m.isShaderMaterial || o.userData.rec || o.userData.keep || o.renderOrder || isDyn(o) || !o.geometry.attributes.normal) return;
      const k = matKey(m) + (o.castShadow ? 1 : 0) + (o.receiveShadow ? 1 : 0); (groups[k] = groups[k] || { m, l: [], c: o.castShadow, r: o.receiveShadow }).l.push(o); });
    let before = 0, after = 0;
    for (const k in groups) { const { m, l, c, r } = groups[k]; before += l.length; after++;
      const geos = l.map(o => { const g = baked(o); if (m.userData.boxUV) boxUV(g, m.userData.boxUV); return g; });
      const attrs = ['position', 'normal']; if (m.map || m.normalMap || m.roughnessMap || m.bumpMap) attrs.push('uv'); if (m.lightMap) attrs.push('uv2');
      const mesh = new THREE.Mesh(mergeGeos(geos, attrs), m); mesh.castShadow = c; mesh.receiveShadow = r; mesh.matrixAutoUpdate = false; scene.add(mesh);
      geos.forEach(g => g.dispose()); l.forEach(o => { o.parent.remove(o); }); }
    console.log('[gfx] мештер:', before, '→', after);
  }
  function mergeLocal(group) { // қозғалатын топтың іші: материал бойынша, өз координатасында
    group.updateMatrixWorld(true); const inv = new THREE.Matrix4().copy(group.matrixWorld).invert(), by = {}, l = [];
    group.traverse(o => { if (o.isMesh) l.push(o); });
    l.forEach(o => { const g = baked(o); g.applyMatrix4(inv); if (o.material.userData.boxUV) boxUV(g, o.material.userData.boxUV); (by[o.material.uuid] = by[o.material.uuid] || { m: o.material, g: [] }).g.push(g); });
    group.children.slice().forEach(c => group.remove(c)); for (const k in by) group.add(new THREE.Mesh(mergeGeos(by[k].g, ['position', 'normal', 'uv']), by[k].m));
  }
  function casterGeo(scene, extra) { // көлеңке түсіретін барлық қозғалмайтын мештер — тек позиция
    scene.updateMatrixWorld(true); const l = extra.slice();
    scene.traverse(o => { if (!o.isMesh || o.isInstancedMesh || !o.castShadow || isDyn(o)) return; const g = new THREE.BufferGeometry(); g.setAttribute('position', o.geometry.attributes.position.isInterleavedBufferAttribute ? o.geometry.toNonIndexed().attributes.position : o.geometry.attributes.position.clone()); if (o.geometry.index) g.setIndex(o.geometry.index); g.applyMatrix4(o.matrixWorld); l.push(g); });
    return mergeGeos(l, ['position']);
  }

  // ---- 4) кадр құбыры ----
  function Pipeline(scene, camera, floor, beam) {
    let rt = null, W = 0, H = 0, CWd = 0, CHt = 0, samples = 4, scale = 1;
    const gl2 = renderer.capabilities.isWebGL2;
    const fxRT = new THREE.WebGLRenderTarget(4, 4, { type: gl2 ? THREE.HalfFloatType : THREE.UnsignedByteType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false, depthBuffer: false, stencilBuffer: false });
    // 1-өту: raymarching эффектілері жарты ажыратымдылықта (пиксель саны 4 есе аз)
    const fxMat = new THREE.ShaderMaterial({ vertexShader: FSV, depthTest: false, depthWrite: false, toneMapped: false,
      defines: { STEPS: mobile ? 14 : 20, BSTEPS: mobile ? 6 : 8 },
      uniforms: { tC: { value: null }, tD: { value: null }, tN: { value: floor.nrm }, tR: { value: floor.rgh }, tS: { value: beam.tex }, res: { value: new THREE.Vector2() }, P: { value: camera.projectionMatrix }, V: { value: camera.matrixWorldInverse }, CW: { value: camera.matrixWorld }, tanF: { value: new THREE.Vector2() }, nf: { value: new THREE.Vector2(camera.near, camera.far) }, time: { value: 0 }, bA: { value: beam.apex }, bB: { value: new THREE.Vector4(beam.cx, beam.cy, beam.w / 2, beam.h / 2) }, bZ: { value: beam.z1 }, bK: { value: 1 } },
      fragmentShader: `
uniform sampler2D tC,tD,tN,tR,tS;uniform vec2 res,tanF,nf;uniform mat4 P,V,CW;uniform float time,bZ,bK;uniform vec3 bA;uniform vec4 bB;varying vec2 vUv;
float linZ(vec2 uv){float d=texture2D(tD,uv).r;return nf.x*nf.y/(nf.y-d*(nf.y-nf.x));} // камерадан оң қашықтық
float ign(vec2 p){return fract(52.9829189*fract(dot(p,vec2(.06711056,.00583715))));}
// паркеттегі шағылыс: экран кеңістігінде сәуле жүргізу (raymarching)
vec4 floorSSR(vec3 wp,vec3 rd,float dist,float jit){
  vec2 fuv=vec2(wp.x,-wp.z)/1.8;vec3 tn=texture2D(tN,fuv,3.).xyz*2.-1.;float rg=texture2D(tR,fuv,3.).g;
  float flat_=1./(1.+dist*.22);vec3 N=normalize(vec3(tn.x*flat_*.55,1.,-tn.y*flat_*.55));
  vec3 R=reflect(rd,N);if(R.y<.01)return vec4(0.);
  vec3 vp=(V*vec4(wp+N*.01,1.)).xyz,vr=mat3(V)*R;
  float t=.05,b=0.,step_=.05+dist*.014;bool hit=false;vec2 huv=vec2(0.);
  t+=step_*jit*.6;float pt=0.,bz=0.;
  for(int i=0;i<STEPS;i++){
    vec3 q=vp+vr*t;if(q.z>-.16)break;vec4 c=P*vec4(q,1.);vec2 uv=c.xy/c.w*.5+.5;
    if(uv.x<0.||uv.x>1.||uv.y>1.||uv.y<0.)break;
    float dz=-q.z-linZ(uv);
    if(dz>0.&&dz<step_*2.2+.12){ // болжамды соғылу → дәлдеу; жіңішке заттың (лента, бағана) ар жағынан өтсе, әрі қарай жүре береміз
      float lo=pt,hi=t,dzf=dz,sz=linZ(uv);
      if(bz>0.&&sz>bz+.15){hit=true;b=t;huv=uv;break;}
      for(int k=0;k<4;k++){float m=(lo+hi)*.5;vec3 r=vp+vr*m;vec4 e=P*vec4(r,1.);vec2 v=e.xy/e.w*.5+.5;dzf=-r.z-linZ(v);if(dzf>0.){hi=m;huv=v;}else lo=m;}
      if(abs(dzf)<.05+hi*.02){hit=true;b=hi;break;}bz=sz;}
    else bz=dz>0.?linZ(uv):0.;
    pt=t;t+=step_;step_*=1.17;}
  if(!hit)return vec4(0.);
  float rad=clamp(b*rg*.03,.001,.010);vec2 asp=vec2(res.y/res.x,1.)*rad;float an=jit*6.2832;vec2 r=vec2(cos(an),sin(an));
  vec3 s=(min(texture2D(tC,huv).rgb,1.5)+min(texture2D(tC,huv+r*asp).rgb,1.5)+min(texture2D(tC,huv-r*asp).rgb,1.5))/3.;
  vec2 e=smoothstep(vec2(0.),vec2(.10),huv)*smoothstep(vec2(0.),vec2(.10),1.-huv);
  float f=pow(1.-clamp(dot(-rd,N),0.,1.),4.);float w=(.03+.30*f)*e.x*e.y*(1.-smoothstep(.55,1.,rg))/(1.+b*.10);
  return vec4(s*w,w);}
// проектордың көлемді сәулесі: конус ішімен raymarching, әр нүкте слайд түсін алады
vec3 beam(vec3 ro,vec3 rd,float tmax,float jit){
  float Z=bZ-bA.z;float t0=0.,t1=tmax;vec3 o=ro-bA;
  // z ∈ [0,Z] және төрт бүйір жазықтық
  if(abs(rd.z)>1e-5){float a=-o.z/rd.z,b=(Z-o.z)/rd.z;t0=max(t0,min(a,b));t1=min(t1,max(a,b));}else if(o.z<0.||o.z>Z)return vec3(0.);
  vec2 cc=(bB.xy-bA.xy)/Z,hh=bB.zw/Z;
  for(int i=0;i<4;i++){vec3 n=i==0?vec3(1.,0.,-(cc.x+hh.x)):i==1?vec3(-1.,0.,cc.x-hh.x):i==2?vec3(0.,1.,-(cc.y+hh.y)):vec3(0.,-1.,cc.y-hh.y);
    float d=dot(n,rd),v=dot(n,o);if(abs(d)<1e-6){if(v>0.)return vec3(0.);}else if(d>0.)t1=min(t1,-v/d);else t0=max(t0,-v/d);}
  if(t1<=t0)return vec3(0.);
  float dt=(t1-t0)/float(BSTEPS);vec3 s=vec3(0.);
  for(int i=0;i<BSTEPS;i++){vec3 p=o+rd*(t0+(float(i)+jit)*dt);float k=max(p.z/Z,.02);
    vec2 q=(p.xy/max(p.z,.02)-cc)/hh;vec2 uv=vec2(.5-q.x*.5,.5+q.y*.5);
    vec3 c=texture2D(tS,uv,3.6).rgb;c=c*c*1.1;c+=.05*smoothstep(0.,.05,dot(c,vec3(.33)));
    vec2 ed=smoothstep(vec2(1.),vec2(.86),abs(q));
    vec3 hq=p+bA;float haze=1.+.34*sin(hq.x*2.1+time*.21+sin(hq.z*1.7-time*.13)*1.3)*sin(hq.y*2.7-time*.17+hq.z*.9);
    s+=c*ed.x*ed.y*haze/(.10+k*1.7);}
  return s*dt*.085*vec3(1.,.95,.86)*bK;}
void main(){
  float j=ign(gl_FragCoord.xy);vec2 nd=vUv*2.-1.;float z=linZ(vUv);vec3 vd=vec3(nd*tanF,-1.),ro=CW[3].xyz,wd=mat3(CW)*vd;float vl=length(wd);vec3 rd=wd/vl,wp=ro+wd*z;
  vec4 o=vec4(0.);if(abs(wp.y)<.004+z*.0012&&z<30.)o=floorSSR(wp,rd,z*vl,j);
  o.rgb+=beam(ro,rd,z*vl,j);gl_FragColor=o;}` });
    // 2-өту: құрастыру + өткірлік + түс түзету
    const mat = new THREE.ShaderMaterial({ vertexShader: FSV, depthTest: false, depthWrite: false, toneMapped: false,
      uniforms: { tC: { value: null }, tF: { value: fxRT.texture }, res: { value: new THREE.Vector2() }, time: { value: 0 } },
      fragmentShader: `
uniform sampler2D tC,tF;uniform vec2 res;uniform float time;varying vec2 vUv;
float ign(vec2 p){return fract(52.9829189*fract(dot(p,vec2(.06711056,.00583715))));}
vec3 toS(vec3 c){return mix(c*12.92,1.055*pow(max(c,vec3(1e-5)),vec3(1./2.4))-.055,step(.0031308,c));}
void main(){
  vec4 raw=texture2D(tC,vUv);vec3 c=raw.rgb;
  // өткірлік (CAS тәрізді): ажыратымдылық түссе де деталь анық қалады
  vec2 px=1./res;vec3 a=texture2D(tC,vUv+vec2(px.x,0.)).rgb,b=texture2D(tC,vUv-vec2(px.x,0.)).rgb,d=texture2D(tC,vUv+vec2(0.,px.y)).rgb,e=texture2D(tC,vUv-vec2(0.,px.y)).rgb;
  vec3 mn=min(c,min(min(a,b),min(d,e))),mx=max(c,max(max(a,b),max(d,e)));c=clamp(c+(c*4.-a-b-d-e)*.14,mn,mx);
  vec2 fp=1.5/res;vec4 fx=.25*(texture2D(tF,vUv+fp)+texture2D(tF,vUv-fp)+texture2D(tF,vUv+vec2(fp.x,-fp.y))+texture2D(tF,vUv+vec2(-fp.x,fp.y)));c=c*(1.-fx.a)+fx.rgb;
  // ---- түс түзету (color grade) ----
  c=min(c,vec3(1.6));
  c*=vec3(1.035,1.,.955);                                         // ақ баланс: жылы кеш жарығы
  float l=dot(c,vec3(.2126,.7152,.0722));
  c=mix(c,c*vec3(.93,.99,1.10),(1.-smoothstep(0.,.10,l))*.55);    // көлеңке — салқын
  c=mix(c,c*vec3(1.05,1.01,.92),smoothstep(.25,.9,l)*.6);         // жарық жер — алтын
  c=mix(vec3(l),c,1.05);
  vec3 s=toS(clamp(c,0.,1.));
  s=mix(s,s*s*(3.-2.*s),.20);                                     // кино контрасты
  vec2 q=(vUv-.5)*vec2(min(res.x/res.y,1.5)/1.5*1.15,1.05);s*=1.-smoothstep(.16,.62,dot(q,q))*.42; // виньетка
  float g=ign(gl_FragCoord.xy+fract(time*7.)*61.)-.5,g2=ign(gl_FragCoord.yx+fract(time*5.)*37.)-.5;
  s+=(g+g2)*(1.4/255.)+g*.010*(1.-l);                             // dither (түс сатылары көрінбейді) + пленка түйіршігі
  gl_FragColor=vec4(s,1.);}` });
    function make() {
      if (rt) { rt.depthTexture && rt.depthTexture.dispose(); rt.dispose(); }
      const o = { type: gl2 ? THREE.HalfFloatType : THREE.UnsignedByteType, format: THREE.RGBAFormat, stencilBuffer: false };
      rt = gl2 && samples > 1 ? new THREE.WebGLMultisampleRenderTarget(W, H, o) : new THREE.WebGLRenderTarget(W, H, o);
      if (rt.isWebGLMultisampleRenderTarget) rt.samples = samples;
      if (gl2) { rt.depthTexture = new THREE.DepthTexture(W, H, THREE.UnsignedIntType); rt.depthTexture.minFilter = rt.depthTexture.magFilter = THREE.NearestFilter; }
      fxRT.setSize(Math.ceil(W / 2), Math.ceil(H / 2));
      for (const m of [mat, fxMat]) { m.uniforms.tC.value = rt.texture; m.uniforms.res.value.set(W, H); } fxMat.uniforms.tD.value = rt.depthTexture || null;
    }
    function fit() { const w = Math.round(CWd * scale), h = Math.round(CHt * scale); if (w === W && h === H && rt) return; W = w; H = h; make(); }
    return { mat, fxMat, get scale() { return scale; },
      setScale(s) { scale = s; if (CWd) fit(); },
      setSamples(n) { if (n === samples) return; samples = n; if (rt) make(); },
      setSize(w, h) { CWd = w; CHt = h; fit(); },
      render(t) {
        mat.uniforms.time.value = fxMat.uniforms.time.value = t % 600; fxMat.uniforms.tanF.value.set(1 / camera.projectionMatrix.elements[0], 1 / camera.projectionMatrix.elements[5]);
        renderer.setRenderTarget(rt); renderer.render(scene, camera); renderer.setRenderTarget(null);
        if (gl2) pass(fxMat, fxRT);
        pass(mat, null);
      } };
  }
  return { pass, bakeTex, bakeLight, mergeStatic, mergeLocal, mergeGeos, casterGeo, boxUV, atlasUV, Pipeline, D, aniso };
};
})(typeof window !== 'undefined' ? window : globalThis);
