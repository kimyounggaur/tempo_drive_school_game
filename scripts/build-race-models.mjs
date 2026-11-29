// Rebuild offline-ready GLBs from the two unmodified Blender exports.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
const { MeshoptSimplifier, MeshoptTangents } = await import(process.env.MESHOPT_MODULE || 'meshoptimizer');
await Promise.all([MeshoptSimplifier.ready, MeshoptTangents.ready]);
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'tempo-race-'));
const dim={SCALAR:1,VEC2:2,VEC3:3,VEC4:4};
const types={5121:Uint8Array,5123:Uint16Array,5125:Uint32Array,5126:Float32Array};

function reduction(name, model) {
  if (model === 'car') {
    if (/wordmark|number shield|roundel|team identification/i.test(name)) return .48;
    if (/one-piece haunched|wraparound canopy|aerofoil|rear diffuser/i.test(name)) return .34;
    if (/wheel_|sidewall|brake rotor|centerlock|gold rim/i.test(name)) return .19;
    if (/dashboard|undertray|cockpit|driver|passenger|steering/i.test(name)) return .18;
    return .30;
  }
  if (name === 'Circuit' || /edge stripe|edge line|finish checker|apex curb|start and finish/i.test(name)) return 1;
  if (/spectator|molded individual seats|service equipment|paddock kart|golden velocity cup|work benches|lighting mast|floodlight|outer barrier/i.test(name)) return .22;
  return .36;
}
function buildModel(model) {
  const input=fs.readFileSync(path.join(root,'input',model+'.glb'));
  const metaLength=input.readUInt32LE(12);
  const raw=input.subarray(28+metaLength);
  const src=JSON.parse(input.subarray(20,20+metaLength));
  const doc=structuredClone(src);
  const chunks=[];
  let offset=0, originalTriangles=0, raceTriangles=0;
  doc.bufferViews=[]; doc.accessors=[];
  function bufferView(data, target) {
    const pad=(4-(offset%4))%4;
    if(pad){chunks.push(Buffer.alloc(pad));offset+=pad;}
    const bytes=Buffer.from(data.buffer,data.byteOffset,data.byteLength);
    const view={buffer:0,byteOffset:offset,byteLength:bytes.length};
    if(target) view.target=target;
    chunks.push(bytes); offset+=bytes.length;
    return doc.bufferViews.push(view)-1;
  }
  function readAccessor(id) {
    const a=src.accessors[id], v=src.bufferViews[a.bufferView], Type=types[a.componentType];
    if(v.byteStride && v.byteStride!==Type.BYTES_PER_ELEMENT*dim[a.type]) throw Error('Unexpected interleaving');
    return new Type(raw.buffer,raw.byteOffset+(v.byteOffset||0)+(a.byteOffset||0),a.count*dim[a.type]);
  }
  function writeAccessor(data,type,componentType,target) {
    const components=dim[type], out={bufferView:bufferView(data,target),type,componentType,count:data.length/components};
    if(target===34962 && type==='VEC3') {
      const min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity];
      for(let i=0;i<data.length;i++){const k=i%3;min[k]=Math.min(min[k],data[i]);max[k]=Math.max(max[k],data[i]);}
      out.min=min;out.max=max;
    }
    return doc.accessors.push(out)-1;
  }
  function addTexture(file,label) {
    const image=doc.images.push({name:label,mimeType:'image/png',bufferView:bufferView(fs.readFileSync(path.join(scratch,file)))})-1;
    return doc.textures.push({source:image})-1;
  }
  for(let i=0;i<src.images.length;i++){
    const im=src.images[i],v=src.bufferViews[im.bufferView], file=path.join(scratch,model+'-'+i);
    const bytes=fs.existsSync(file)?fs.readFileSync(file):raw.subarray(v.byteOffset||0,(v.byteOffset||0)+v.byteLength);
    doc.images[i].bufferView=bufferView(bytes);
  }
  if(model==='car') {
    for(const [name,normal,roughness] of [['TG | Track rubber','tread.png',.85],['TG | Spun steel','rotor.png',.65]]) {
      const mat=doc.materials.find(m=>m.name===name);
      mat.normalTexture={index:addTexture(normal,name+' | high-poly normal bake'),scale:roughness};
    }
  }
  for (const [i,mesh] of src.meshes.entries()) {
    const nodeName=src.nodes.find(n=>n.mesh===i)?.name ?? mesh.name;
    for(const [k,p] of mesh.primitives.entries()) {
      const pos=readAccessor(p.attributes.POSITION), norm=readAccessor(p.attributes.NORMAL);
      const oldIndices=readAccessor(p.indices), srcTriangles=oldIndices.length/3;
      const mat=doc.materials[p.material];
      const fit= reduction(nodeName,model);
      const hasUV=p.attributes.TEXCOORD_0!=null;
      const tire= model==='car' && /^Wheel_(Front|Rear)_[LR]$/.test(nodeName) && mat.name==='TG | Track rubber';
      const rotor= model==='car' && /^Cross-drilled brake rotor/.test(nodeName) && mat.name==='TG | Spun steel';
      const weight=hasUV?[.06,.06,.06,.2,.2]:[.06,.06,.06];
      const uv=hasUV ? readAccessor(p.attributes.TEXCOORD_0) : null;
      const attr=hasUV ? new Float32Array(pos.length/3*5) : norm;
      if(hasUV) for(let v=0;v<pos.length/3;v++) {
        attr.set(norm.subarray(v*3,v*3+3),v*5); attr.set(uv.subarray(v*2,v*2+2),v*5+3);
      }
      let indices=Uint32Array.from(oldIndices);
      if(fit<1 && srcTriangles>24) {
        const count=Math.max(12,Math.round(srcTriangles*fit))*3;
        const flags=['Permissive','RegularizeLight'];
        if (/one-piece haunched shell|wraparound canopy/i.test(nodeName)) flags.push('LockBorder');
        [indices]=MeshoptSimplifier.simplifyWithAttributes(indices,pos,3,attr,weight.length,weight,null,count,.12,flags);
      }
      const generatedUV=tire||rotor;
      // Preserve Circuit's exported paired verge array; both visual modes share its exact centerline.
      let originalMap;
      if(nodeName==='Circuit') originalMap=Array.from({length:pos.length/3},(_,idx)=>idx);
      else {
        const local=new Map();
        originalMap=[];
        for(let s=0;s<indices.length;s++){
          const before=indices[s];
          if(!local.has(before)){local.set(before,originalMap.length);originalMap.push(before);}
          indices[s]=local.get(before);
        }
      }
      const dst=doc.meshes[i].primitives[k];
      const channels={};
      // Duplicate only tire seam vertices whose triangles cross u=0.
      if(generatedUV) {
        const srcU=originalMap.map(v=>{
          const x=pos[v*3], y=pos[v*3+1], z=pos[v*3+2];
          return tire?[(Math.atan2(z,x)/(2*Math.PI)+1)%1,(y+.141)/.282]:[.5+x/.44,.5+z/.44];
        });
        if(tire) {
          const seams=new Map();
          for(let s=0;s<indices.length;s+=3) {
            const tri=indices.subarray(s,s+3),us=[...tri].map(v=>srcU[v][0]);
            if(Math.max(...us)-Math.min(...us)<.5)continue;
            for(let j=0;j<3;j++){
              const v=tri[j]; if(srcU[v][0]>.5) continue;
              if(!seams.has(v)){seams.set(v,srcU.length);srcU.push([srcU[v][0]+1,srcU[v][1]]);originalMap.push(originalMap[v]);}
              tri[j]=seams.get(v);
            }
          }
        }
        channels.TEXCOORD_0=Float32Array.from(srcU.flat());
        dst.attributes.TEXCOORD_0=writeAccessor(channels.TEXCOORD_0,'VEC2',5126,34962);
      }
      for(const [channel,accessorId] of Object.entries(p.attributes)) {
        const old=readAccessor(accessorId), a=src.accessors[accessorId], stride=dim[a.type], out=new old.constructor(originalMap.length*stride);
        for(const [idx,from] of originalMap.entries()) out.set(old.subarray(from*stride,from*stride+stride),idx*stride);
        channels[channel]=out;
        dst.attributes[channel]=writeAccessor(out,a.type,a.componentType,34962);
      }
      if(mat.normalTexture && channels.TEXCOORD_0) {
        // These source meshes split normals/UVs at seams. Keep their indexed route positions intact.
        const corners=MeshoptTangents.generateTangents(indices,channels.POSITION,3,channels.NORMAL,3,channels.TEXCOORD_0,2,['Compatible']);
        const tangent=new Float32Array(originalMap.length*4);
        for(let corner=0;corner<indices.length;corner++) {
          tangent.set(corners.subarray(corner*4,corner*4+4),indices[corner]*4);
        }
        for(let v=0;v<originalMap.length;v++) {
          if(Math.abs(tangent[v*4+3])===1) continue;
          // A wrapped UV seam may leave its original vertex unreferenced.
          const [nx,ny,nz]=channels.NORMAL.subarray(v*3,v*3+3);
          const dir=Math.abs(nx)<.8?[0,nz,-ny]:[-nz,0,nx];
          const magnitude=Math.hypot(...dir)||1;
          tangent.set([dir[0]/magnitude,dir[1]/magnitude,dir[2]/magnitude,1],v*4);
        }
        dst.attributes.TANGENT=writeAccessor(tangent,'VEC4',5126,34962);
      }
      const indexType=originalMap.length>65535?5125:5123;
      dst.indices=writeAccessor(types[indexType].from(indices),'SCALAR',indexType,34963);
      originalTriangles+=srcTriangles; raceTriangles+=indices.length/3;
    }
  }
  const bin=Buffer.concat(chunks),binPad=(4-bin.length%4)%4;
  doc.buffers=[{byteLength:bin.length}];
  const rawJSON=Buffer.from(JSON.stringify(doc)),jsonLen=Math.ceil(rawJSON.length/4)*4;
  const output=Buffer.alloc(28+jsonLen+bin.length+binPad);
  output.writeUInt32LE(0x46546c67);output.writeUInt32LE(2,4);output.writeUInt32LE(output.length,8);
  output.writeUInt32LE(jsonLen,12);output.write('JSON',16);
  output.fill(32,20,20+jsonLen);rawJSON.copy(output,20);
  output.writeUInt32LE(bin.length+binPad,20+jsonLen);output.write('BIN\x00',24+jsonLen);bin.copy(output,28+jsonLen);
  fs.mkdirSync(path.join(root,'assets'),{recursive:true});
  fs.writeFileSync(path.join(root,'assets',model+'.glb'),output);
  console.log(model,JSON.stringify({originalTriangles,raceTriangles,bytes:output.length}));
}
try {
  execFileSync('python3',[path.join(root,'scripts','bake-race-textures.py'),path.join(root,'input'),scratch],{stdio:'inherit'});
  buildModel('car');buildModel('track');
} finally { fs.rmSync(scratch,{recursive:true,force:true}); }
