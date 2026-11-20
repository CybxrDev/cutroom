"""Finds pictures that vanish for 1 to 3 frames in finished videos: python3 scripts/blinks.py video.mp4 ...
Flash transitions and cuts of a few frames are found too, so look at what it reports."""
import os, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
def scan(f):
    w,h=48,48; b=subprocess.run(["/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg","-v","error","-i",f,"-vf",f"scale={w}:{h},format=gray","-fps_mode","passthrough","-f","rawvideo","-"],capture_output=True).stdout
    n=w*h; F=[b[i:i+n] for i in range(0,len(b),n)]; d=lambda x,y:sum(abs(p-q) for p,q in zip(x,y))/n; out=[]
    for i in range(1,len(F)-3):
        if d(F[i-1],F[i])>18:
            for k in(1,2,3):
                if d(F[i-1],F[i+k])<7: out.append(f"frame {i}, {k} long"); break
    return os.path.basename(os.path.dirname(f)),os.path.basename(f),out
fs=sys.argv[1:]
with ThreadPoolExecutor(3) as p:
    for r in p.map(scan,fs): print(*r)
