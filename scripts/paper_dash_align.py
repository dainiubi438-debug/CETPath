"""卷面词框：破折号两边的词按墨迹重新切（2026-12-03）。

paper_word_align.py 把破折号的墨迹算进了旁边的词，后面一串词都往前错位
（cet6-2025-06-2 第 6 页 "suspect—not wrongly—that"：点 not 查成 wrongly）。
只动句子里被破折号连着的那一串词：左右以串外的邻词为界，去掉破折号后按空隙切成同样多的墨迹块；
块数对不上、宽度变化太大的跳过不改。

用法：python3 scripts/paper_dash_align.py <words目录> <pdf目录> <输出目录>
"""
import pymupdf, json, re, sys, glob, os, numpy as np
Z=3.0
DASH=set('-—–')
def dash_pairs(p):
    """(i, i+1)：句子里 i 后面紧跟破折号/连字符再接 i+1"""
    by={}
    for i,w in enumerate(p['w']): by.setdefault(w[5],[]).append(i)
    out=set()
    for si,idx in by.items():
        s=p['s'][si] if si < len(p['s']) else ''
        cur=0; pos=[]
        for i in idx:
            k=s.find(p['w'][i][0],cur)
            if k<0: pos=None; break
            pos.append((i,k,k+len(p['w'][i][0]))); cur=k+len(p['w'][i][0])
        if not pos: continue
        for (i,_,e),(j,b,_) in zip(pos,pos[1:]):
            mid=s[e:b]
            if j==i+1 and any(c in DASH for c in mid) and mid.strip() and set(mid.strip())<=DASH: out.add(i)
    return out
def segments(p):
    segs=[]; cur=[]
    for i,w in enumerate(p['w']):
        if cur:
            q=p['w'][cur[-1]]
            if abs((q[2]+q[4])/2-(w[2]+w[4])/2)>3 or w[1]<q[1]: segs.append(cur); cur=[]
        cur.append(i)
    if cur: segs.append(cur)
    return segs
def fit(ink, p, seg, lo, hi):
    ws=[p['w'][i] for i in seg]
    x0=lo; x1=hi
    y0=min(w[2] for w in ws); y1=max(w[4] for w in ws)
    a,b=int(x0*Z),int(np.ceil(x1*Z)); r0,r1=int(y0*Z),int(np.ceil(y1*Z))
    m=ink[r0:r1,a:b]
    if m.size==0: return None
    H=m.shape[0]; col=m.any(0)
    thin=np.zeros(m.shape[1],bool)
    for c in np.flatnonzero(col):
        rows=np.flatnonzero(m[:,c]); ext=rows[-1]-rows[0]+1; cen=(rows[0]+rows[-1])/2/H
        thin[c]= ext<=max(2,0.16*H) and 0.3<=cen<=0.78
    # 连续的细列够长才是破折号/连字符
    blank=~col.copy(); c=0; n=len(thin)
    while c<n:
        if thin[c]:
            d=c
            while d<n and thin[d]: d+=1
            if d-c>=4.5*Z: blank[c:d]=True  # 破折号；连字符短，留在词里
            c=d
        else: c+=1
    # 墨迹块与空隙
    runs=[]; c=0
    while c<n:
        if not blank[c]:
            d=c
            while d<n and not blank[d]: d+=1
            runs.append([c,d]); c=d
        else: c+=1
    k=len(seg)
    if len(runs)<k: return None
    while len(runs)>k:
        gaps=[runs[t+1][0]-runs[t][1] for t in range(len(runs)-1)]
        t=int(np.argmin(gaps)); runs[t]=[runs[t][0],runs[t+1][1]]; del runs[t+1]
    gaps=[runs[t+1][0]-runs[t][1] for t in range(len(runs)-1)]
    if gaps and min(gaps)<1.2*Z: return None
    # 句尾点号、逗号不算进词
    for r in runs:
        while r[1]-r[0]>2:
            rows=np.flatnonzero(m[:,r[1]-1])
            if len(rows) and rows[0]<0.62*H: break
            r[1]-=1
    return [[round((a+r[0])/Z,1),round((a+r[1])/Z,1)] for r in runs]
def fix(pid, wdir, pdfdir, outdir=None):
    W=json.load(open(f'{wdir}/{pid}.words.json')); pdf=pymupdf.open(f'{pdfdir}/{pid}.pdf'); ch=[]
    for pi,p in enumerate(W['pages']):
        if pi>=len(pdf): break
        dp=dash_pairs(p)
        if not dp: continue
        pg=pdf[pi]; sc=Z*pg.rect.width/p['width'] if p.get('width') else Z
        pix=pg.get_pixmap(matrix=pymupdf.Matrix(sc,sc),colorspace=pymupdf.csGRAY)
        ink=np.frombuffer(pix.samples,np.uint8).reshape(pix.height,pix.width)<165
        for line in segments(p):
            # 破折号两边的词连成一串，左右各以串外的邻词为界
            runs=[]
            for i in line:
                if i in dp and i+1 in line:
                    if runs and i<=runs[-1][-1]+1: runs[-1]+= [x for x in (i,i+1) if x>runs[-1][-1]]
                    else: runs.append([i,i+1])
            for seg in runs:
                a=line.index(seg[0]); b=line.index(seg[-1])
                lo=p['w'][line[a-1]][3]+0.5 if a>0 else p['w'][seg[0]][1]-1
                hi=p['w'][line[b+1]][1]-0.5 if b+1<len(line) else p['w'][seg[-1]][3]+1
                r=fit(ink,p,seg,lo,hi)
                if r and any(not 0.4<(x[1]-x[0])/max(p['w'][i][3]-p['w'][i][1],1)<2.5 for i,x in zip(seg,r)): r=None
                if not r: ch.append((pi+1,seg[0],'skip')); continue
                if max(max(abs(p['w'][i][1]-x[0]),abs(p['w'][i][3]-x[1])) for i,x in zip(seg,r))<2: continue
                ch.append((pi+1,seg[0],[(p['w'][i][0],p['w'][i][1],p['w'][i][3],x[0],x[1]) for i,x in zip(seg,r)]))
                for i,x in zip(seg,r): p['w'][i][1],p['w'][i][3]=x
    if outdir and any(c[2]!='skip' for c in ch):
        json.dump(W,open(f'{outdir}/{pid}.words.json','w'),ensure_ascii=False,separators=(',',':'))
    return ch
if __name__=='__main__':
    wdir,pdfdir,outdir=sys.argv[1:4]; os.makedirs(outdir,exist_ok=True); tot=sk=0
    for f in sorted(glob.glob(f'{wdir}/*.words.json')):
        pid=os.path.basename(f)[:-11]; ch=fix(pid,wdir,pdfdir,outdir)
        a=sum(c[2]!='skip' for c in ch); s=sum(c[2]=='skip' for c in ch); tot+=a; sk+=s
        if ch: print(pid,'fixed',a,'skip',s,flush=True)
    print('TOTAL segs fixed',tot,'skipped',sk)
