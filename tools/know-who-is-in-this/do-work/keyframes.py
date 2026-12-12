"""Keyframes of an MP4 or MOV read by byte ranges only. The moov (the file's index) is read, its sync samples listed, and one
keyframe's bytes fetched and decoded alone: about 2-4 MB for a 4K H.264 frame, where ffmpeg's -ss over the same stream read
about 37 MB. Files this does not read (H.265 and others have no avcC box) answer None from parse(); the caller then seeks with
ffmpeg -ss (about 6-9 MB a 1080p frame)."""
"""Keyframes of an MP4 read by byte ranges only: parse the moov, list sync samples, read one keyframe's bytes, decode it alone."""
import struct,urllib.request,subprocess,numpy as np,cv2
import sys
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from
def rng(base,ident,a,n):
    import time
    req=urllib.request.Request(base+ident,headers={'Range':f'bytes={a}-{a+n-1}'})
    for k in range(5):
        try: return urllib.request.urlopen(req,timeout=180).read()
        except Exception: time.sleep(3*(k+1))
    return urllib.request.urlopen(req,timeout=180).read()
def boxes(b,o=0,end=None):
    end=len(b) if end is None else end
    while o+8<=end:
        sz,t=struct.unpack('>I4s',b[o:o+8]);h=8
        if sz==1: sz=struct.unpack('>Q',b[o+8:o+16])[0];h=16
        elif sz==0: sz=end-o
        yield t.decode('latin1'),o+h,o+sz
        o+=sz
def find(b,path,o=0,end=None):
    for t,s,e in boxes(b,o,end):
        if t==path[0]:
            if len(path)==1: return s,e
            r=find(b,path[1:],s,e)
            if r: return r
def moov(base,ident):
    off=0
    while True:
        h=rng(base,ident,off,16);sz,t=struct.unpack('>I4s',h[:8]);hs=8
        if sz==1: sz=struct.unpack('>Q',h[8:16])[0];hs=16
        if t==b'moov': return rng(base,ident,off,sz)
        off+=sz
def parse(mb):
    for t,s,e in boxes(mb):
        if t!='moov': continue
        for t2,s2,e2 in boxes(mb,s,e):
            if t2!='trak': continue
            hd=find(mb,['mdia','hdlr'],s2,e2)
            if mb[hd[0]+8:hd[0]+12]!=b'vide': continue
            ts=struct.unpack('>I',mb[find(mb,['mdia','mdhd'],s2,e2)[0]+12:][:4])[0] if mb[find(mb,['mdia','mdhd'],s2,e2)[0]]==0 else None
            st=find(mb,['mdia','minf','stbl'],s2,e2);S,E=st
            g=lambda n:find(mb,[n],S,E)
            a,_=g('stsd');avc=None
            # avcC inside avc1 entry
            i=mb.find(b'avcC',a,E)
            if i<0: return None
            c=i+4;nal_len=(mb[c+4]&3)+1;ns=mb[c+5]&31;p=c+6;sps=[];pps=[]
            for _ in range(ns): l=struct.unpack('>H',mb[p:p+2])[0];sps.append(mb[p+2:p+2+l]);p+=2+l
            npp=mb[p];p+=1
            for _ in range(npp): l=struct.unpack('>H',mb[p:p+2])[0];pps.append(mb[p+2:p+2+l]);p+=2+l
            a,_=g('stts');n=struct.unpack('>I',mb[a+4:a+8])[0];stts=[struct.unpack('>II',mb[a+8+8*k:a+16+8*k]) for k in range(n)]
            a,_=g('stsz');ssz,cnt=struct.unpack('>II',mb[a+4:a+12]);sizes=np.frombuffer(mb[a+12:a+12+4*cnt],'>u4') if ssz==0 else np.full(cnt,ssz)
            a,_=g('stss');n=struct.unpack('>I',mb[a+4:a+8])[0];sync=np.frombuffer(mb[a+8:a+8+4*n],'>u4').astype(int)-1
            a,e3=g('stsc');n=struct.unpack('>I',mb[a+4:a+8])[0];stsc=[struct.unpack('>III',mb[a+8+12*k:a+20+12*k]) for k in range(n)]
            co=g('co64');w=8
            if co is None: co=g('stco');w=4
            a,_=co;n=struct.unpack('>I',mb[a+4:a+8])[0];offs=np.frombuffer(mb[a+8:a+8+w*n],'>u8' if w==8 else '>u4').astype(np.int64)
            # per-sample offsets
            so=np.zeros(cnt,np.int64);k=0
            for ci in range(n):
                spc=[x for x in stsc if x[0]<=ci+1][-1][1];o=offs[ci]
                for _ in range(spc):
                    if k>=cnt: break
                    so[k]=o;o+=int(sizes[k]);k+=1
            dur=sum(c*d for c,d in stts)/cnt  # constant rate assumed
            ts=struct.unpack('>I',mb[find(mb,['mdia','mdhd'],s2,e2)[0]+12:][:4])[0]
            return dict(nal_len=nal_len,sps=sps,pps=pps,sync=sync,sizes=sizes,off=so,fps=ts/dur,count=cnt)
def plan(info,a,b,every=1.0):
    """keyframes in [a,b], at most one per `every` seconds (nearest to each grid time); returns (time,offset,size)"""
    kt=info['sync']/info['fps'];out=[];t=a
    while t<=b:
        i=int(np.argmin(abs(kt-t)));k=int(info['sync'][i])
        if a-1<=kt[i]<=b+1 and (not out or out[-1][0]!=kt[i]): out.append((float(kt[i]),int(info['off'][k]),int(info['sizes'][k])))
        t+=every
    return out
def decode(info,data,w=3840):
    nl=info['nal_len'];ann=b'';sc=b'\x00\x00\x00\x01'
    for x in info['sps']+info['pps']: ann+=sc+x
    p=0
    while p<len(data):
        l=int.from_bytes(data[p:p+nl],'big');ann+=sc+data[p+nl:p+nl+l];p+=nl+l
    r=subprocess.run([FFMPEG,'-v','error','-f','h264','-i','-','-frames:v','1','-vf',f'scale={w}:-2','-f','image2pipe','-vcodec','png','-'],input=ann,capture_output=True,timeout=120)
    return cv2.imdecode(np.frombuffer(r.stdout,np.uint8),cv2.IMREAD_COLOR) if r.stdout else None
