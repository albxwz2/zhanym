# Бастапқы медиа файлдарынан *.js жасайды (base64). Жоба папкасының түберінен іске қос:
#   python build_media.py <бастапқы медиа папкасы>
# Бастапқы папкада photos/, assets/, videos/, music/ болуы керек.
# Кодтамас бұрын сығу: JPG/PNG -> JPG q85 max2048px (Pillow), .glb -> gltf-transform (npx, meshopt+jpeg),
# аудио -> mp3 128kbps, видео -> h264 crf28 max720p (ffmpeg). Сығу сәтсіз болса (құрал жоқ) бастапқы байтпен жалғастырады.
import base64,json,os,sys,subprocess,tempfile,shutil
src=sys.argv[1] if len(sys.argv)>1 else 'source-media'
_tmp=tempfile.mkdtemp(prefix='build_media_')

def compress_image(path):
    try:
        from PIL import Image
        im=Image.open(path);im=im.convert('RGB')
        if max(im.size)>2048:
            k=2048/max(im.size);im=im.resize((round(im.width*k),round(im.height*k)),Image.LANCZOS)
        out=os.path.join(_tmp,os.path.basename(path)+'.jpg');im.save(out,'JPEG',quality=85,optimize=True)
        return out,'image/jpeg'
    except Exception as e:
        print('  [сурет сығылмады, бастапқы қолданылады]',path,e);return path,None

def compress_audio(path):
    try:
        out=os.path.join(_tmp,os.path.basename(path)+'.mp3')
        subprocess.run(['ffmpeg','-y','-i',path,'-b:a','128k',out],check=True,capture_output=True)
        return out,'audio/mpeg'
    except Exception as e:
        print('  [аудио сығылмады, бастапқы қолданылады]',path,e);return path,None

# ЕСКЕРТУ: v1/v2 (video-1/2.js) ұзақ фриз-сагасында қолмен кесіліп/бұрылып/baseline-profile-ге
# қайта кодталған (portrait->landscape crop, т.б.) — осы жалпы compress_video оларға қайта қолданылса,
# сол қолмен түзетілген нәтиже жоғалады. v1, v2 — 2016x240 «жиналған» пішім (CLAUDE.md қара) (2026-12-29 ауыстырылды). Жаңа video source-media/videos-қа қосылса да, v1/v2-ні осы скрипт
# арқылы қайта жасамас бұрын сол саганың қорытындысын ("Lesson for next time") қайта оқу керек.
def compress_video(path):
    try:
        out=os.path.join(_tmp,os.path.basename(path)+'.mp4')
        subprocess.run(['ffmpeg','-y','-i',path,'-vf',"scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease",
            '-c:v','libx264','-crf','28','-preset','veryfast','-c:a','aac','-b:a','128k',out],check=True,capture_output=True)
        return out,'video/mp4'
    except Exception as e:
        print('  [видео сығылмады, бастапқы қолданылады]',path,e);return path,None

def compress_glb(path):
    try:
        out=os.path.join(_tmp,os.path.basename(path))
        subprocess.run(['npx','--yes','@gltf-transform/cli','optimize',path,out,
            '--compress','meshopt','--texture-compress','jpeg','--texture-size','2048'],check=True,capture_output=True,shell=(os.name=='nt'))
        return out
    except Exception as e:
        print('  [glb сығылмады, бастапқы қолданылады]',path,e);return path

def js(entries,out,kind=None):
    with open(out,'w') as f:
        for key,mime,path in entries:
            full=os.path.join(src,path)
            if kind=='image':full,m2=compress_image(full);mime=m2 or mime
            elif kind=='audio':full,m2=compress_audio(full);mime=m2 or mime
            elif kind=='video':full,m2=compress_video(full);mime=m2 or mime
            elif kind=='glb':full=compress_glb(full)
            f.write('window.__A[%s]=[%s,"%s"];\n'%(json.dumps(key),json.dumps(mime),base64.b64encode(open(full,'rb').read()).decode()))

js([(f'photos/p{i}.jpg','image/jpeg',f'photos/p{i}.jpg') for i in range(1,11)],'photos.js','image')
js([('assets/card.png','image/png','assets/card.png')],'extras.js','image')
for i in (1,2):
    js([(f'videos/v{i}.mp4','video/mp4',f'videos/v{i}.mp4')],f'video-{i}.js') # жиналған пішім — қайта сығылмайды
for i in (1,): # m4a — сығылмай, бастапқы сапада
    js([(f'music/m{i}.m4a','audio/mp4',f'music/m{i}.m4a')],f'music-{i}.js')
js([('assets/start-bg.jpg','image/jpeg','assets/start-bg.jpg')],'start-bg.js','image')
shutil.rmtree(_tmp,ignore_errors=True)
print('дайын')
