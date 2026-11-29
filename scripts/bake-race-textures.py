"""Bake wheel embossing from the original vertices; resample large mobile textures."""
from io import BytesIO
from pathlib import Path
import json
import struct
import sys
import numpy as np
from PIL import Image
from scipy.ndimage import gaussian_filter, distance_transform_edt

src, dst = map(Path, sys.argv[1:3])

def glb(name):
    b = (src / (name + '.glb')).read_bytes()
    size = struct.unpack_from('<I', b, 12)[0]
    return json.loads(b[20:20 + size]), b[28 + size:]

def image_source(doc, data, image):
    view = doc['bufferViews'][image['bufferView']]
    start = view.get('byteOffset', 0)
    return Image.open(BytesIO(data[start:start + view['byteLength']]))

def resample(model):
    doc, data = glb(model)
    for i, item in enumerate(doc['images']):
        pixels = image_source(doc, data, item)
        name = item['name']
        maximum = 1024 if model == 'track' else 768
        if name == 'terrain_field_n': maximum = 512
        if max(pixels.size) <= maximum: continue
        pixels.thumbnail((maximum, maximum), Image.Resampling.LANCZOS)
        if name.endswith('_n'):
            xyz = np.asarray(pixels.convert('RGB'), dtype=float)/127.5 - 1
            xyz /= np.maximum(np.linalg.norm(xyz, axis=2, keepdims=True), 1e-6)
            pixels = Image.fromarray(np.uint8(np.clip((xyz+1)*127.5,0,255)))
        if item['mimeType'] == 'image/png':
            pixels.save(dst / f'{model}-{i}', 'PNG', optimize=True)
        else:
            pixels.save(dst / f'{model}-{i}', 'JPEG', quality=87, optimize=True)

def accessor(doc,data,idx):
    a = doc['accessors'][idx]
    view = doc['bufferViews'][a['bufferView']]
    dtype = {5126:'<f4',5125:'<u4',5123:'<u2',5121:'u1'}[a['componentType']]
    count = {'SCALAR': 1, 'VEC3': 3}[a['type']]
    return np.frombuffer(data, dtype, count=a['count']*count,
            offset=view.get('byteOffset',0)+a.get('byteOffset',0)).reshape(-1,count)

def raster(height, xy, values):
    """Orthographic maximum-depth rasterization with barycentric interpolation."""
    h,w = height.shape
    lo = np.maximum(np.floor(xy.min(axis=0)).astype(int),0)
    hi = np.minimum(np.ceil(xy.max(axis=0)).astype(int),[w-1,h-1])
    if np.any(lo>hi): return
    (x1,y1),(x2,y2),(x3,y3) = xy
    den=(y2-y3)*(x1-x3)+(x3-x2)*(y1-y3)
    if abs(den)<1e-9:return
    px,py=np.meshgrid(np.arange(lo[0],hi[0]+1)+.5,np.arange(lo[1],hi[1]+1)+.5)
    a=((y2-y3)*(px-x3)+(x3-x2)*(py-y3))/den
    b=((y3-y1)*(px-x3)+(x1-x3)*(py-y3))/den
    c=1-a-b
    keep=(a>=-1e-6)&(b>=-1e-6)&(c>=-1e-6)
    v=np.where(keep,a*values[0]+b*values[1]+c*values[2],-np.inf)
    patch=height[lo[1]:hi[1]+1,lo[0]:hi[0]+1]
    np.maximum(patch,v,out=patch)

def bake(part):
    doc,data=glb('car')
    tire=part=='tread'
    node=next(n for n in doc['nodes'] if n['name']==('Wheel_Front_L' if tire else 'Cross-drilled brake rotor Front L'))
    w,h=(768,128) if tire else (256,256)
    height=np.full((h,w),-np.inf)
    for prim in doc['meshes'][node['mesh']]['primitives']:
        mat=doc['materials'][prim['material']]['name']
        if (tire and mat.endswith('sidewall')) or (not tire and 'graphite' in mat):continue
        pos=accessor(doc,data,prim['attributes']['POSITION']).astype(float)
        x,y,z=pos.T
        if tire:
            u=(np.arctan2(z,x)/(2*np.pi)+1)%1
            v=(y+.141)/.282
            depth=np.hypot(x,z)
        else:
            u=.5+x/.44; v=.5+z/.44; depth=-y
        px=np.stack([u*w,v*h],axis=1)
        for ids in accessor(doc,data,prim['indices']).reshape(-1,3):
            poly=px[ids].copy()
            if tire and np.ptp(poly[:,0])>w/2:
                poly[poly[:,0]<w/2,0]+=w
                raster(height,poly-np.array([w,0]),depth[ids])
            raster(height,poly,depth[ids])
    empty=~np.isfinite(height)
    if tire:
        nearest=distance_transform_edt(empty,return_distances=False,return_indices=True)
        height[empty]=height[tuple(nearest[:,empty])]
        height-=np.quantile(height,.90,axis=1,keepdims=True)
    else:
        height[empty]=.081
        yy,xx=np.ogrid[:h,:w]
        radius=np.hypot((xx+.5-w/2)*.44/w,(yy+.5-h/2)*.44/h)
        height[(radius<.105)|(radius>.208)]=.09
    height=gaussian_filter(height,.65,mode=('nearest','wrap' if tire else 'nearest'))
    v,u=np.gradient(height)
    dx=2*np.pi*.359/w if tire else .44/w
    dy=.282/h if tire else .44/h
    n=np.stack([-u/dx,-v/dy,np.ones_like(u)],axis=2)
    n/=np.linalg.norm(n,axis=2,keepdims=True)
    Image.fromarray(np.uint8(np.clip((n+1)*127.5,0,255))).save(dst/(part+'.png'),optimize=True)
    assert np.std(n[:,:,0])+np.std(n[:,:,1])>.01

if __name__=='__main__':
    for kind in ('car','track'):resample(kind)
    for part in ('tread','rotor'):bake(part)
