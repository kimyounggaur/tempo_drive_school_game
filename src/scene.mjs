import * as THREE from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {mergeGeometries} from 'three/addons/utils/BufferGeometryUtils.js';
import route from '../assets/route.json' with {type:'json'};

export const routePoints = route.points;
const distances = [0];
for (let i = 1; i < routePoints.length; i++) {
  const a = routePoints[i - 1], b = routePoints[i];
  distances.push(distances[i - 1] + Math.hypot(b[0]-a[0], b[1]-a[1], b[2]-a[2]));
}
export const routeLength = distances.at(-1);
export function getRoutePoint(fraction) {
  const d = (fraction - Math.floor(fraction)) * routeLength;
  let lo = 0, hi = distances.length - 1;
  while (hi - lo > 1) {
    const mid = (hi + lo) >>> 1;
    if (distances[mid] > d) hi = mid;
    else lo = mid;
  }
  const t = (d - distances[lo]) / (distances[hi] - distances[lo]);
  return routePoints[lo].map((x, k) => x + (routePoints[hi][k] - x) * t);
}
export const routeAt = getRoutePoint;

const forwardAxis = new THREE.Vector3(1,0,0);
const frontWheel = /^Wheel_(Front|Rear)_([LR])(?:_\d+)?$/;
const startLamp = /Timing\s*[/|]\s*(?:Scarlet LEDs|Crimson lens)/i;
const textureSlots = ['map','bumpMap','normalMap','roughnessMap','metalnessMap','emissiveMap','alphaMap','aoMap','lightMap','clearcoatMap','clearcoatNormalMap','clearcoatRoughnessMap'];
const streams = ['position','normal','tangent','uv','uv1','color','surface','glow'];

// Bake solid glTF paint parameters into vertices so the original colours, emission,
// roughness, metal and clearcoat survive a material merge. Decals and glass keep their material.
function paletteMaterial(side, coat, solids) {
  const key = side + ':' + coat;
  if (solids.has(key)) return solids.get(key);
  const mat = coat ? new THREE.MeshPhysicalMaterial({clearcoat:1}) : new THREE.MeshStandardMaterial();
  mat.name = 'Original paint / '+key;
  mat.vertexColors = true; mat.side = side; mat.roughness = 1; mat.metalness = 1;
  mat.onBeforeCompile = shader => {
    shader.vertexShader = 'attribute vec4 surface; attribute vec3 glow; varying vec4 vSurface; varying vec3 vGlow;\n' +
      shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvSurface=surface; vGlow=glow;');
    let fs = shader.fragmentShader.replace('#include <roughnessmap_fragment>', 'float roughnessFactor=vSurface.x;')
      .replace('#include <metalnessmap_fragment>', 'float metalnessFactor=vSurface.y;')
      .replace('#include <emissivemap_fragment>', 'totalEmissiveRadiance=vGlow;');
    if (coat) {
      const chunk = THREE.ShaderChunk.lights_physical_fragment
        .replace('material.clearcoat = clearcoat;', 'material.clearcoat = vSurface.z;')
        .replace('material.clearcoatRoughness = clearcoatRoughness;', 'material.clearcoatRoughness = vSurface.w;');
      fs = fs.replace('#include <lights_physical_fragment>',chunk);
    }
    shader.fragmentShader = 'varying vec4 vSurface; varying vec3 vGlow;\n'+fs;
  };
  mat.customProgramCacheKey = () => 'tempo-gltf-palette-'+Number(coat);
  solids.set(key,mat);
  return mat;
}
function constantAttribute(count, values) {
  const array = new Float32Array(count * values.length);
  for (let i = 0; i < array.length; i += values.length) array.set(values,i);
  return new THREE.BufferAttribute(array, values.length);
}
function fixedTrackLights(root) {
  const lights = [];
  root.updateMatrixWorld(true);
  root.traverse(light => {
    if (!light.isSpotLight && !light.isPointLight) return;
    const point = light.getWorldPosition(new THREE.Vector3());
    const aiming = light.isSpotLight ? light.target.getWorldPosition(new THREE.Vector3()).sub(point).normalize() : null;
    lights.push({point,aiming,cone:light.isSpotLight ? Math.cos(light.angle) : 0,color:light.color});
  });
  return lights;
}
function applyTrackLight(geometry, lights) {
  const positions=geometry.attributes.position, normals=geometry.attributes.normal;
  const existing=geometry.attributes.color, target=new Float32Array(positions.count*3);
  for (let i=0;i<positions.count;i++) {
    const x=positions.getX(i),y=positions.getY(i),z=positions.getZ(i);
    let r=.82,g=.86,b=.94;
    for (const {point,aiming,cone,color} of lights) {
      const dx=point.x-x,dy=point.y-y,dz=point.z-z,dist2=dx*dx+dy*dy+dz*dz;
      if (dist2>1050 || dist2<.04) continue;
      const inv=1/Math.sqrt(dist2);
      const facing=Math.max(0,(dx*normals.getX(i)+dy*normals.getY(i)+dz*normals.getZ(i))*inv);
      const spot=aiming ? Math.max(0,Math.min(1,(-(dx*aiming.x+dy*aiming.y+dz*aiming.z)*inv-cone)*8)) : 1;
      const light=.48*facing*spot/(1+dist2/52);
      r+=light*color.r; g+=light*color.g; b+=light*color.b;
    }
    target[i*3]=r*(existing?.getX(i)??1);
    target[i*3+1]=g*(existing?.getY(i)??1);
    target[i*3+2]=b*(existing?.getZ(i)??1);
  }
  geometry.setAttribute('color',new THREE.BufferAttribute(target,3));
}
function makeBatch(root, isCar, palette, lamps) {
  root.updateMatrixWorld(true);
  const output = new THREE.Group();
  const fixedLights=isCar?[]:fixedTrackLights(root);
  const wheels = new Map(), groups = new Map(), temp = new THREE.Vector3();
  root.traverse(obj => {
    if (!obj.isMesh || !obj.geometry?.attributes.position) return;
    let mount = output, wheel;
    if (isCar) {
      for (let n = obj; n; n = n.parent) {
        if (frontWheel.test(n.name)) { wheel = n; break; }
      }
      if (wheel) {
        if (!wheels.has(wheel)) {
          const pivot = new THREE.Group();
          pivot.name = wheel.name;
          wheel.getWorldPosition(pivot.position);
          wheels.set(wheel,pivot);
          output.add(pivot);
        }
        mount = wheels.get(wheel);
      }
    }
    const source = obj.material;
    if (!source?.isMaterial) throw Error('Unsupported multi-material glTF mesh.');
    const original = obj.geometry;
    const g = original.clone();
    const world = obj.matrixWorld.clone();
    if (wheel) world.premultiply(new THREE.Matrix4().makeTranslation(-mount.position.x,-mount.position.y,-mount.position.z));
    g.applyMatrix4(world);
    if (world.determinant() < 0 && g.index) {
      const ix = g.index.array;
      for (let i=0; i<ix.length; i+=3) { const a=ix[i];ix[i]=ix[i+1];ix[i+1]=a; }
    }
    g.clearGroups();
    const lamp = startLamp.test(source.name);
    const solid = source.isMeshStandardMaterial && !source.transparent && !source.alphaTest && !source.vertexColors &&
      !lamp && !textureSlots.some(slot => source[slot]) && !source.transmission;
    let mat = source;
    const count = g.getAttribute('position').count;
    if (solid) {
      const coat = (source.clearcoat || 0) > 0;
      mat = paletteMaterial(source.side, coat, palette);
      g.setAttribute('color',constantAttribute(count,source.color.toArray()));
      g.setAttribute('surface',constantAttribute(count,[source.roughness,source.metalness,source.clearcoat || 0,source.clearcoatRoughness || 0]));
      g.setAttribute('glow',constantAttribute(count,source.emissive.toArray().map(c=>c*source.emissiveIntensity)));
      g.deleteAttribute('uv'); g.deleteAttribute('uv1');
    }
    if (lamp && !lamps.includes(source)) lamps.push(source);
    for (const a of Object.keys(g.attributes)) if (!streams.includes(a)) g.deleteAttribute(a);
    if (!g.attributes.normal) g.computeVertexNormals();
    if (fixedLights.length && !source.transparent && !lamp) {
      applyTrackLight(g,fixedLights);
      mat.vertexColors=true;
    }
    if (!g.index) g.setIndex(Array.from({length:count},(_,i)=>i));
    // Transparent panes must be depth-sorted individually. The other geometry is
    // merged within trackside regions so the GPU can cull scenery behind a turn.
    let region = '';
    if (!isCar) {
      g.computeBoundingBox();g.boundingBox.getCenter(temp);
      region = Math.floor((temp.x+75)/34)+','+Math.floor((temp.z+50)/33);
    }
    const key = [mount.id,mat.id,region,Object.keys(g.attributes).sort().join(),mat.transparent?obj.id:''].join('|');
    if (!groups.has(key)) groups.set(key,{mat,mount,parts:[]});
    groups.get(key).parts.push(g);
  });
  for (const {parts,mat,mount} of groups.values()) {
    const geom = parts.length===1?parts[0]:mergeGeometries(parts);
    if (!geom) throw Error('Incompatible track mesh layout.');
    if (parts.length>1) for (const p of parts) p.dispose();
    geom.computeBoundingSphere();
    const mesh = new THREE.Mesh(geom,mat);
    mesh.receiveShadow = !isCar;
    mesh.castShadow = isCar && !mat.transparent;
    mesh.matrixAutoUpdate = false;
    mount.add(mesh);
  }
  return {root:output,wheels:[...wheels.values()]};
}

function shiftSigns(scene) {
  const signs=[];
  for (const {position,gear,up} of [{position:.5,gear:3,up:true},{position:.75,gear:2,up:false}]) {
    const canvas=document.createElement('canvas');
    canvas.width=256;canvas.height=144;
    const c=canvas.getContext('2d');
    c.fillStyle='#142a37';c.fillRect(3,3,250,138);
    c.strokeStyle=up?'#a8edd6':'#ffc779';c.lineWidth=6;c.strokeRect(5,5,246,134);
    c.fillStyle=c.strokeStyle;c.textAlign='center';c.textBaseline='middle';c.font='bold 91px system-ui';
    c.fillText((up?'↑':'↓')+' '+gear,128,72);
    const texture=new THREE.CanvasTexture(canvas);
    texture.colorSpace=THREE.SRGBColorSpace;
    const plate=new THREE.Sprite(new THREE.SpriteMaterial({map:texture,color:0xffffff,depthWrite:false,fog:true}));
    const at=new THREE.Vector3().fromArray(routeAt(position));
    const next=new THREE.Vector3().fromArray(routeAt(position+.005)).sub(at).normalize();
    plate.position.copy(at);plate.position.x-=next.z*6.4;plate.position.z+=next.x*6.4;plate.position.y+=2.4;
    plate.scale.set(3.1,1.75,1);
    scene.add(plate);
    signs.push({plate,gear});
  }
  return signs;
}

function skyTexture() {
  const c = document.createElement('canvas'); c.width=512; c.height=256;
  const ctx=c.getContext('2d'), sky=ctx.createLinearGradient(0,0,0,256);
  for (const [p,color] of [[0,'#121e53'],[.22,'#283c75'],[.40,'#667bac'],[.50,'#b7a8b9'],[.54,'#66768b'],[.70,'#42495b'],[1,'#333846']]) sky.addColorStop(p,color);
  ctx.fillStyle=sky;ctx.fillRect(0,0,512,256);
  // The stadium lighting panels are broad highlights in the vehicle's reflection.
  for (const [x,y,w] of [[42,84,54],[245,95,34],[357,62,42]]) {
    const shine=ctx.createRadialGradient(x,y,.5,x,y,w);
    shine.addColorStop(0,'rgba(255,246,213,.94)'); shine.addColorStop(.16,'rgba(227,236,255,.67)'); shine.addColorStop(1,'rgba(200,220,255,0)');
    ctx.fillStyle=shine;ctx.fillRect(x-w,y-w,w*2,w*2);
  }
  const texture = new THREE.CanvasTexture(c);
  texture.colorSpace=THREE.SRGBColorSpace;
  texture.mapping = THREE.EquirectangularReflectionMapping;
  return texture;
}
function gradientTexture() {
  const c=document.createElement('canvas');c.width=c.height=96;
  const ctx=c.getContext('2d'), g=ctx.createRadialGradient(48,48,0,48,48,47);
  g.addColorStop(0,'rgba(255,255,255,1)');g.addColorStop(.52,'rgba(255,255,255,.83)');g.addColorStop(1,'rgba(255,255,255,0)');
  ctx.fillStyle=g;ctx.fillRect(0,0,96,96);
  return new THREE.CanvasTexture(c);
}
function horizon(scene) {
  for(let i=0;i<2;i++) {
    const radius=155+i*54, pos=[],indices=[];
    for(let j=0;j<=128;j++) {
      const a=j/128*Math.PI*2;
      const h=7+i*3 + Math.sin(a*7+i)*2.2 + Math.sin(a*13+.65)*1.6+Math.cos(a*21-.4*i)*.65;
      const x=radius*Math.cos(a), z=radius*Math.sin(a);
      pos.push(x,-9,z,x,h,z);
      if(j){ const k=2*j; indices.push(k-2,k,k-1,k,k+1,k-1); }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position',new THREE.Float32BufferAttribute(pos,3));geo.setIndex(indices);
    scene.add(new THREE.Mesh(geo,new THREE.MeshBasicMaterial({color:i?0x4a5577:0x35466a,side:THREE.DoubleSide,fog:false})));
  }
  const field=new THREE.Mesh(new THREE.PlaneGeometry(550,550),new THREE.MeshStandardMaterial({color:0x263e49,roughness:1}));
  field.rotation.x=-Math.PI/2;field.position.y=-.62;scene.add(field);
}
function releaseTrees(trees) {
  const geometries=new Set(), materials=new Set(), textures=new Set(), images=new Set();
  for(const t of trees) t?.traverse(obj=>{
    if(obj.geometry) geometries.add(obj.geometry);
    for(const mat of (Array.isArray(obj.material)?obj.material:[obj.material])) {
      if(!mat?.isMaterial)continue;materials.add(mat);
      for(const v of Object.values(mat)) if(v?.isTexture) textures.add(v);
    }
  });
  for(const tex of textures){if(tex.source?.data?.close) images.add(tex.source.data);tex.dispose();}
  for(const image of images) image.close();
  for(const g of geometries)g.dispose();
  for(const m of materials)m.dispose();
}

export async function createScene(canvas,{car,track,onLost,high=false}={}) {
  if(!car || !track)throw Error('차량 또는 서킷 파일이 없습니다.');
  let ctxLost=false, renderer, scene, carGL, trackGL, environment, sky, stamp, pmrem, shadowKey, disposed=false;
  const release = () => {
    if(disposed)return;disposed=true;
    canvas.removeEventListener('webglcontextlost',lost);
    releaseTrees([carGL?.scene,trackGL?.scene,scene]);
    environment?.dispose();sky?.dispose();stamp?.dispose();pmrem?.dispose();shadowKey?.shadow?.dispose();
    if(renderer) renderer.dispose();
  };
  function lost(e) {
    e.preventDefault();ctxLost=true;
    if(!disposed)onLost?.();
  }
  try {
    renderer=new THREE.WebGLRenderer({canvas,alpha:false,antialias:true,powerPreference:'high-performance'});
    canvas.addEventListener('webglcontextlost',lost);
    renderer.setClearColor(0x405c88);
    renderer.outputColorSpace=THREE.SRGBColorSpace;renderer.toneMapping=THREE.ACESFilmicToneMapping;renderer.toneMappingExposure=1.08;
    renderer.shadowMap.enabled=Boolean(high);renderer.shadowMap.type=THREE.PCFShadowMap;
    const loader=new GLTFLoader();
    const parsed=await Promise.allSettled([loader.parseAsync(car,''),loader.parseAsync(track,'')]);
    carGL=parsed[0].value;trackGL=parsed[1].value;
    for(const result of parsed) if(result.status==='rejected') throw result.reason;
    if(ctxLost)throw Error('3D 컨텍스트가 중단됐습니다.');
    scene=new THREE.Scene();scene.fog=new THREE.FogExp2(0x59688a,.0048);
    sky=skyTexture();
    // Indoor/reflection capture is generated once. Specular lobes sample this filtered map.
    try {
      pmrem=new THREE.PMREMGenerator(renderer);
      environment=pmrem.fromEquirectangular(sky);
      scene.environment=environment.texture;scene.environmentIntensity=.93;
    } finally {pmrem?.dispose();pmrem=null;}
    scene.background=sky;scene.backgroundIntensity=.7;
    const palette=new Map(),lamps=[];
    const vehicle=makeBatch(carGL.scene,true,palette,lamps), course=makeBatch(trackGL.scene,false,palette,lamps);
    const driver=new THREE.Group();driver.add(vehicle.root);scene.add(course.root,driver);
    const dome=new THREE.HemisphereLight(0xd8e9ff,0x614c58,1.28);scene.add(dome);
    shadowKey=new THREE.DirectionalLight(0xffe5c7,2.1);scene.add(shadowKey,shadowKey.target);
    if(high) {
      shadowKey.castShadow=true;shadowKey.shadow.mapSize.set(512,512);
      Object.assign(shadowKey.shadow.camera,{left:-7,right:7,top:7,bottom:-7,near:1,far:45});
      shadowKey.shadow.camera.updateProjectionMatrix();shadowKey.shadow.bias=-.00025;
    }
    const rim=new THREE.DirectionalLight(0x91b9ff,1.3);rim.position.set(-26,14,-33);scene.add(rim);
    horizon(scene);
    const signs=shiftSigns(scene);
    stamp=gradientTexture();
    const shadow = new THREE.Mesh(new THREE.PlaneGeometry(3.5,6.2),new THREE.MeshBasicMaterial({map:stamp,color:0x060d19,opacity:.62,transparent:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-1}));
    shadow.rotation.x=-Math.PI/2;shadow.position.y=.02;shadow.renderOrder=1;driver.add(shadow);
    const glow=new THREE.SpriteMaterial({map:stamp,color:0x5cf6ff,opacity:.6,depthWrite:false,blending:THREE.AdditiveBlending});
    const trails=[];
    for(const x of [-.61,.61]) {const p=new THREE.Sprite(glow);p.position.set(x,.3,2.18);p.scale.set(.54,.32,1);driver.add(p);trails.push(p);}
    const fixtures = new THREE.Group();
    const lampGlow = new THREE.SpriteMaterial({map:stamp,color:0xffeed4,opacity:.24,depthWrite:false,blending:THREE.AdditiveBlending});
    trackGL.scene.traverse(obj => {
      if (!obj.isSpotLight) return;
      const sprite = new THREE.Sprite(lampGlow);
      obj.getWorldPosition(sprite.position);
      if (sprite.position.y < 7) return;
      sprite.scale.set(1.75,1.1,1);
      fixtures.add(sprite);
    });
    scene.add(fixtures);
    // The race uses baked copies of geometry. Discard the import graphs now to avoid
    // retaining two full models on phones; textured and glass materials live in the batches.
    const retained=new Set();
    for (const tree of [vehicle.root,course.root]) tree.traverse(o=>{if(o.material)retained.add(o.material);});
    for (const source of [carGL.scene,trackGL.scene]) source.traverse(o=>{
      o.geometry?.dispose();
      if(o.material && !retained.has(o.material))o.material.dispose();
    });
    carGL=null;trackGL=null;
    for (const mat of lamps) { mat.emissiveIntensity=.025;mat.color.setHex(0x151b26); }
    // The five physical racing lights stay dark. Four separate beat lamps share the audio-clock index.
    const launchLights = new THREE.InstancedMesh(new THREE.SphereGeometry(.105,10,6),new THREE.MeshBasicMaterial({toneMapped:false}),4);
    const pose = new THREE.Matrix4(), lightOff = new THREE.Color(0x324c59), lightOn = new THREE.Color(0x8ff7e1);
    for(let i=0;i<4;i++){
      pose.makeTranslation(-2.1,4.44,24+(i-1.5)*.39);
      launchLights.setMatrixAt(i,pose);launchLights.setColorAt(i,lightOff);
    }
    launchLights.frustumCulled = false;
    scene.add(launchLights);
    const camera=new THREE.PerspectiveCamera(56,1,.12,440);
    const look=new THREE.Vector3(), carPoint=new THREE.Vector3(), direction=new THREE.Vector3(), behind=new THREE.Vector3(), ahead=new THREE.Vector3();
    const sunOffset=new THREE.Vector3(-12,19,8);
    let lastW=0,lastH=0,lastRatio=0,lastLit=null,lastFrame=null,reduced=false;
    function resize() {
      const width=canvas.clientWidth||canvas.parentElement?.clientWidth||1,height=canvas.clientHeight||canvas.parentElement?.clientHeight||1;
      // Cap total pixels as well as device pixel ratio on high-density screens.
      const ratio=Math.min(window.devicePixelRatio||1, reduced ? .88 : high ? 1.65 : 1.15,Math.sqrt((reduced?470000:high?1950000:850000)/(width*height)));
      if(width===lastW && height===lastH && ratio===lastRatio) return false;
      lastW=width;lastH=height;lastRatio=ratio;renderer.setPixelRatio(ratio);renderer.setSize(width,height,false);
      camera.aspect=width/height;camera.updateProjectionMatrix();lastFrame=null;return true;
    }
    function render(progress,opts={}) {
      if(disposed||ctxLost)return;
      resize();
      const calm=Boolean(opts.calm), boost=Boolean(opts.boost);
      const lit=opts.countdown && !calm ? Math.max(0,Math.min(4,Number(opts.beat)||0)) : 0;
      const gear=Math.max(1,Math.min(3,Number(opts.gear)||1));
      progress=Number.isFinite(progress)?progress:0;
      const shift=Boolean(opts.shift);
      const flags=(calm?1:0)+(boost?2:0)+lit*4+gear*32+(shift?256:0);
      if(lastFrame?.p===progress && lastFrame.flags===flags)return;
      lastFrame={p:progress,flags};
      if(lastLit!==lit) {
        launchLights.visible=lit>0;
        for(let i=0;i<4;i++)launchLights.setColorAt(i,lit===i+1?lightOn:lightOff);
        launchLights.instanceColor.needsUpdate=true;
        lastLit=lit;
      }
      carPoint.fromArray(getRoutePoint(progress));
      behind.fromArray(getRoutePoint(progress-.0032));ahead.fromArray(getRoutePoint(progress+.0032));
      direction.subVectors(ahead,behind).normalize();
      driver.position.copy(carPoint);driver.position.y+=.034;
      const yaw=Math.atan2(-direction.x,-direction.z);
      driver.rotation.y=yaw;
      for(const wheel of vehicle.wheels)wheel.quaternion.setFromAxisAngle(forwardAxis,-progress*routeLength/.365);
      for(const tr of trails)tr.visible=boost&&!calm&&!reduced;
      for(const sign of signs) sign.plate.material.color.setHex(shift && sign.gear===gear && !calm ? 0xffffff : 0xdbe3e8);
      const lead=calm?8.4:8.1+(gear-1)*.45;
      // Look ahead along the road before corners; the horizon stays level.
      look.fromArray(getRoutePoint(progress+lead/routeLength));look.y+=.68;
      const narrow=camera.aspect<1.05;
      const gap=calm?10.2:(narrow?10.85:8.95);
      camera.position.copy(carPoint).addScaledVector(direction,-gap);camera.position.y+=calm?4.45:(narrow?4.35:3.55);
      camera.lookAt(look);
      const fov=calm?56:(narrow?62:53)+(gear-1)*1.45+(boost?1.75:0);
      if(camera.fov!==fov){camera.fov=fov;camera.updateProjectionMatrix();}
      shadowKey.position.copy(carPoint).add(sunOffset);shadowKey.target.position.copy(carPoint);
      renderer.render(scene,camera);
    }
    function setReducedQuality(value=true) {
      if(reduced===Boolean(value)||disposed)return;
      reduced=Boolean(value);
      fixtures.visible=!reduced;
      renderer.shadowMap.enabled=Boolean(high)&&!reduced;
      lastFrame=null;resize();
    }
    resize();render(0);
    return {render,resize,setReducedQuality,dispose:release,get stats(){return {...renderer.info.render,programs:renderer.info.programs?.length||0,pixelRatio:lastRatio,reducedQuality:reduced};}};
  } catch(error) {release();throw error;}
}

// This optional viewer has a separate GL lifetime. The classroom clock never calls it.
export async function createGarage(canvas,{car,onLost}={}) {
  if(!car) throw Error('차량 모델 파일이 없습니다.');
  let renderer,scene,gltf,sky,environment,stamp,disposed=false,lostContext=false;
  function lost(event) {
    event.preventDefault();lostContext=true;
    if(!disposed)onLost?.();
  }
  function dispose() {
    if(disposed)return;disposed=true;
    canvas.removeEventListener('webglcontextlost',lost);
    releaseTrees([scene,gltf?.scene]);
    environment?.dispose();sky?.dispose();stamp?.dispose();
    renderer?.dispose();
  }
  try {
    renderer=new THREE.WebGLRenderer({canvas,alpha:false,antialias:true,powerPreference:'low-power'});
    canvas.addEventListener('webglcontextlost',lost);
    gltf=await new GLTFLoader().parseAsync(car,'');
    if(lostContext)throw Error('차고 화면이 중단됐습니다.');
    scene=new THREE.Scene();
    scene.background=new THREE.Color(0x141e31);scene.fog=new THREE.FogExp2(0x141e31,.049);
    sky=skyTexture();
    const pmrem=new THREE.PMREMGenerator(renderer);
    try {environment=pmrem.fromEquirectangular(sky);} finally{pmrem.dispose();}
    scene.environment=environment.texture;scene.environmentIntensity=1.00;
    renderer.outputColorSpace=THREE.SRGBColorSpace;
    renderer.toneMapping=THREE.ACESFilmicToneMapping;renderer.toneMappingExposure=1.12;
    // Preserve the source hierarchy and materials, including separate cabin glazing and decals.
    const importedLights=[];
    gltf.scene.traverse(node=>{if(node.isLight) importedLights.push(node);});
    for(const light of importedLights)light.removeFromParent();
    scene.add(gltf.scene);
    const bounds = new THREE.Box3().setFromObject(gltf.scene), centre=bounds.getCenter(new THREE.Vector3()),size=bounds.getSize(new THREE.Vector3());
    const length=Math.max(size.x,size.z,1),floorY=bounds.min.y-.01;
    const platform = new THREE.Mesh(new THREE.CylinderGeometry(length*.91,length*.95,.16,64),new THREE.MeshStandardMaterial({color:0x384856,roughness:.74,metalness:.25}));
    platform.position.set(centre.x,floorY-.08,centre.z);scene.add(platform);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(length*.90,.016,5,96),new THREE.MeshBasicMaterial({color:0x73ccd4}));
    ring.position.set(centre.x,floorY-.035,centre.z);ring.rotation.x=-Math.PI/2;scene.add(ring);
    const floor=new THREE.Mesh(new THREE.PlaneGeometry(70,70),new THREE.MeshStandardMaterial({color:0x19283b,roughness:.81}));
    floor.position.y=floorY-.18;floor.rotation.x=-Math.PI/2;scene.add(floor);
    stamp=gradientTexture();
    const contact=new THREE.Mesh(new THREE.PlaneGeometry(size.x*1.55,length*1.17),new THREE.MeshBasicMaterial({map:stamp,color:0x030912,transparent:true,opacity:.83,depthWrite:false}));
    contact.position.set(centre.x,floorY+.007,centre.z);contact.rotation.x=-Math.PI/2;contact.renderOrder=1;scene.add(contact);
    scene.add(new THREE.HemisphereLight(0xd5eaff,0x60525f,1.5));
    for(const [x,y,z,c,intensity] of [[-4,6,-5,0xffe6cc,2.25],[4,4,4,0x95beff,1.8],[-1,2,6,0x9dffff,.7]]) {
      const lamp=new THREE.DirectionalLight(c,intensity);
      lamp.position.set(x,y,z);scene.add(lamp);
    }
    const camera=new THREE.PerspectiveCamera(40,1,.06,85);
    let w=0,h=0,prev=null;
    function resize(){
      const width=canvas.clientWidth||1,height=canvas.clientHeight||1;
      if(width===w&&height===h)return false;
      w=width;h=height;
      renderer.setPixelRatio(Math.min(1.45,window.devicePixelRatio||1,Math.sqrt(1300000/(w*h))));
      renderer.setSize(w,h,false);camera.aspect=w/h;camera.updateProjectionMatrix();prev=null;return true;
    }
    function render(time=0){
      if(disposed||lostContext)return;
      resize();
      const t=Number.isFinite(time)?time:0;
      if(t===prev)return;prev=t;
      const a=.66+t*.17, radius=length*(camera.aspect<1?1.40/camera.aspect:1.37);
      camera.position.set(centre.x+Math.sin(a)*radius,centre.y+.33*radius,centre.z-Math.cos(a)*radius);
      camera.lookAt(centre.x,centre.y-.04,centre.z);renderer.render(scene,camera);
    }
    resize();render(0);
    return {render,resize,dispose};
  } catch(e) {dispose();throw e;}
}
