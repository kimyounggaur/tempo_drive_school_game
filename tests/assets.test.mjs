import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {test} from 'node:test';

function glb(file) {
  const data=readFileSync(new URL('../assets/'+file+'.glb',import.meta.url));
  assert.equal(data.toString('ascii',0,4),'glTF');
  assert.equal(data.readUInt32LE(8),data.byteLength);
  const jsonBytes=data.readUInt32LE(12);
  return {doc:JSON.parse(data.subarray(20,20+jsonBytes)),bin:data.subarray(28+jsonBytes)};
}
function geometryCount(doc) {
  return doc.meshes.reduce((sum,m)=>sum+m.primitives.reduce((n,p)=>n+doc.accessors[p.indices].count/3,0),0);
}

test('race scene fits the proposed whole-scene geometry budget and has fully embedded images',()=>{
  const car=glb('car'),track=glb('track');
  const carTriangles=geometryCount(car.doc);
  assert.ok(carTriangles>=40000 && carTriangles<=70000);
  assert.ok(carTriangles+geometryCount(track.doc)<=150000);
  for (const asset of [car,track]) {
    for (const image of asset.doc.images) {
      assert.ok(Number.isInteger(image.bufferView),'external bitmap '+image.name);
      const {byteOffset=0,byteLength}=asset.doc.bufferViews[image.bufferView];
      assert.ok(byteLength>8 && byteOffset+byteLength<=asset.bin.length);
    }
  }
});

test('independent wheel pivots, fixed brake calipers, decals, glass and baked normal maps survive export',()=>{
  const {doc}=glb('car');
  for(const side of ['L','R'])for(const axle of ['Front','Rear']) {
    const wheel=doc.nodes.find(n=>n.name==='Wheel_'+axle+'_'+side);
    assert.equal(wheel.translation.length,3);
    assert.ok(wheel.children.length>0);
    const fixed=doc.nodes.findIndex(n=>n.name==='Fixed blue brake caliper '+axle+' '+side);
    assert.ok(fixed>=0 && !wheel.children.includes(fixed));
  }
  assert.ok(doc.materials.some(m=>m.alphaMode==='MASK' && m.pbrMetallicRoughness.baseColorTexture));
  assert.ok(doc.materials.some(m=>m.alphaMode==='BLEND'));
  for(const name of ['TG | Spun steel','TG | Track rubber']) {
    const index=doc.materials.findIndex(m=>m.name===name);
    assert.ok(doc.materials[index].normalTexture);
    const primitives=doc.meshes.flatMap(m=>m.primitives).filter(p=>p.material===index);
    assert.ok(primitives.length>=4);
    for(const p of primitives) assert.ok(Number.isInteger(p.attributes.TEXCOORD_0) && Number.isInteger(p.attributes.TANGENT));
  }
});

test('optimized Circuit keeps the exact source verge vertices used to derive the main oval',()=>{
  const {doc,bin}=glb('track');
  const road=doc.nodes.find(n=>n.name==='Circuit');
  const a=doc.accessors[doc.meshes[road.mesh].primitives[0].attributes.POSITION];
  const v=doc.bufferViews[a.bufferView],off=(v.byteOffset||0)+(a.byteOffset||0);
  const bytes=bin.subarray(off,off+a.count*3*4);
  assert.equal(createHash('sha256').update(bytes).digest('hex'),'4444417fb12ac58e44329d39122ee167192bebb92ec584e07dfcbac282fc8889');
  assert.equal(doc.extensions.KHR_lights_punctual.lights.length,13);
  assert.ok(doc.nodes.some(n=>n.name.includes('Northern chicane')));
});
