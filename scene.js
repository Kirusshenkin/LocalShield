import * as T from './node_modules/three/build/three.module.js'

// Ключи сцен (контракт PLAN.md §3). Запасной путь — числовой body.dataset.page 0–5.
const keys=Object.freeze(['home','issues','passed','protection','signatures','files','tools','storage','system','apps'])
const pageKeys=['home','issues','passed','protection','signatures','files']
window.LSScene={keys}

const TAU=Math.PI*2,FOV=22,REST_YAW=-.34,FIT_H=2.6,FIT_W=2.75,FIT_D=1.75
// Бюджет (IDLE.md): в простое — ноль кадров; при движении — не чаще ~60 к/с даже на 120 Гц;
// в памяти не больше CACHE_MAX собранных сцен. Плотность холста ≤ 1.5 вместе с MSAA: на Retina это
// на 44 % меньше закрашиваемых пикселей, чем 2×, а края гладкие (2× без MSAA давал заметную лесенку).
const MIN_FRAME_MS=12,CACHE_MAX=4,MAX_DPR=1.5

// Нормали выдавленных деталей. Фаски сглаживаются (без граней), а плоские торцы получают лёгкую
// «подушку»: наклон нормали линеен по координатам, поэтому блик плавный при любой триангуляции.
// Геометрия и число треугольников не меняются.
const CREASE=Math.cos(50*Math.PI/180),PILLOW=.2
function soften(g){
 if(g.index)return g // расчёт ниже — для треугольников без индекса, как их строит ExtrudeGeometry
 const p=g.attributes.position,n=p.count,face=new Float32Array(n),out=new Float32Array(n*3)
 const a=new T.Vector3(),b=new T.Vector3(),c=new T.Vector3(),fn=[],groups=new Map()
 g.computeBoundingBox()
 const bb=g.boundingBox,half=Math.max(bb.max.x-bb.min.x,bb.max.y-bb.min.y)/2||1,cx=(bb.max.x+bb.min.x)/2,cy=(bb.max.y+bb.min.y)/2
 for(let i=0;i<n;i+=3){
  a.fromBufferAttribute(p,i);b.fromBufferAttribute(p,i+1);c.fromBufferAttribute(p,i+2)
  const w=new T.Vector3().crossVectors(c.clone().sub(b),a.clone().sub(b)),len=w.length()
  const u=len>1e-12?w.clone().divideScalar(len):new T.Vector3(0,0,1)
  fn.push({u,w,cap:len>1e-12&&Math.abs(u.z)>.9999})
  for(let j=i;j<i+3;j++){
   face[j]=i/3
   const k=Math.round(p.getX(j)*1e4)+','+Math.round(p.getY(j)*1e4)+','+Math.round(p.getZ(j)*1e4),l=groups.get(k)
   if(l)l.push(i/3);else groups.set(k,[i/3])
  }
 }
 const sum=new T.Vector3()
 for(const [k,list] of groups){
  const pos=k.split(',')
  groups.set(k,{list,x:(pos[0]/1e4-cx)/half,y:(pos[1]/1e4-cy)/half})
 }
 for(let j=0;j<n;j++){
  const own=fn[face[j]],q=groups.get(Math.round(p.getX(j)*1e4)+','+Math.round(p.getY(j)*1e4)+','+Math.round(p.getZ(j)*1e4))
  let cap=own.cap?own:null
  sum.set(0,0,0)
  for(const f of q.list)if(fn[f].u.dot(own.u)>CREASE){sum.add(fn[f].w);if(fn[f].cap)cap=fn[f]}
  if(cap)sum.set(q.x*PILLOW,q.y*PILLOW,Math.sign(cap.u.z))
  else if(sum.lengthSq()<1e-18)sum.copy(own.u)
  sum.normalize().toArray(out,j*3)
 }
 g.setAttribute('normal',new T.BufferAttribute(out,3))
 return g
}

function roundPoly(pts,r){
 const s=new T.Shape(),n=pts.length
 for(let i=0;i<n;i++){
  const p=pts[i],a=pts[(i+n-1)%n],b=pts[(i+1)%n]
  const da=Math.hypot(a[0]-p[0],a[1]-p[1]),db=Math.hypot(b[0]-p[0],b[1]-p[1])
  const p1=[p[0]+(a[0]-p[0])*r/da,p[1]+(a[1]-p[1])*r/da],p2=[p[0]+(b[0]-p[0])*r/db,p[1]+(b[1]-p[1])*r/db]
  if(i)s.lineTo(p1[0],p1[1]);else s.moveTo(p1[0],p1[1])
  s.quadraticCurveTo(p[0],p[1],p2[0],p2[1])
 }
 s.closePath();return s
}
const rect=(w,h,r)=>roundPoly([[-w/2,-h/2],[w/2,-h/2],[w/2,h/2],[-w/2,h/2]],Math.max(.005,Math.min(r,Math.min(w,h)/2-.002)))
const circle=r=>new T.Shape().absarc(0,0,r,0,TAU,false)
function sector(r0,r1,a0,a1){const s=new T.Shape();s.absarc(0,0,r1,a0,a1,false);s.absarc(0,0,r0,a1,a0,true);s.closePath();return s}

// Набор деталей: всё добавляется в root, z — центр детали по глубине.
function kit(root){
 const add=(geo,mat,x=0,y=0,z=0)=>{const m=new T.Mesh(geo,mat);m.position.set(x,y,z);root.add(m);return m}
 const plate=(shape,mat,depth,bevel,x=0,y=0,z=0)=>{
  const g=new T.ExtrudeGeometry(shape,{depth,bevelEnabled:bevel>0,bevelThickness:bevel,bevelSize:bevel,bevelSegments:4,curveSegments:24})
  g.translate(0,0,-depth/2);return add(soften(g),mat,x,y,z)
 }
 const slab=(w,h,d,r,mat,x=0,y=0,z=0)=>{
  const b=Math.min(.06,d*.3,r*.5)
  return plate(rect(w-2*b,h-2*b,Math.max(r-b,.01)),mat,Math.max(d-2*b,.008),b,x,y,z)
 }
 const disc=(r,d,mat,x=0,y=0,z=0,bevel=.05)=>{const b=Math.min(bevel,d*.3);return plate(circle(r-b),mat,Math.max(d-2*b,.008),b,x,y,z)}
 const ball=(r,mat,x=0,y=0,z=0)=>add(new T.SphereGeometry(r,20,14),mat,x,y,z)
 const cyl=(r,h,mat,x=0,y=0,z=0)=>add(new T.CylinderGeometry(r,r,h,28),mat,x,y,z)
 const torus=(R,t,arc,mat,x=0,y=0,z=0,rot=0)=>{const m=add(new T.TorusGeometry(R,t,14,64,arc),mat,x,y,z);m.rotation.z=rot;return m}
 function pipe(points,z,r,mat){
  const v=points.map(([x,y])=>new T.Vector3(x,y,z))
  v.forEach((p,i)=>{ball(r,mat,p.x,p.y,p.z);if(i)add(new T.TubeGeometry(new T.LineCurve3(v[i-1],p),1,r,16,false),mat)})
 }
 return {add,plate,slab,disc,ball,cyl,torus,pipe}
}

const builders={
 home(k,M){
  const s=new T.Shape()
  s.moveTo(0,1.37);s.quadraticCurveTo(.57,1.06,1.14,.96);s.bezierCurveTo(1.16,-.36,1,-.9,0,-1.43);s.bezierCurveTo(-1,-.9,-1.16,-.36,-1.14,.96);s.closePath()
  k.plate(s,M.metal,.24,.09,0,0,-.14)
  k.plate(s,M.tint,.12,.07,0,-.02,.1).scale.set(.86,.86,1)
  k.pipe([[-.52,.04],[-.14,-.34],[.54,.42]],.3,.11,M.porcelain)
 },
 issues(k,M){
  const t=roundPoly([[0,1.3],[1.42,-1.08],[-1.42,-1.08]],.26)
  k.plate(t,M.metal,.22,.08,0,0,-.13)
  k.plate(t,M.tint,.12,.07,0,-.046,.1).scale.set(.84,.84,1)
  k.pipe([[0,.52],[0,-.2]],.3,.12,M.porcelain)
  k.ball(.135,M.porcelain,0,-.6,.3)
 },
 passed(k,M){
  k.disc(1.2,.36,M.metal,0,0,-.08)
  k.disc(1.0,.2,M.tint,0,0,.12)
  k.torus(1.06,.06,TAU,M.glass,0,0,.17)
  k.pipe([[-.56,.02],[-.16,-.38],[.6,.42]],.3,.12,M.porcelain)
 },
 protection(k,M){
  k.torus(.62,.16,Math.PI,M.metal,0,.42,0)
  for(const x of [-.62,.62])k.cyl(.16,.52,M.metal,x,.18,0)
  k.slab(2,1.55,.62,.26,M.tint,0,-.62,0)
  k.slab(1.6,1.15,.06,.18,M.glass,0,-.62,.32)
  k.disc(.17,.06,M.dark,0,-.5,.37,.02)
  k.slab(.12,.36,.06,.05,M.dark,0,-.7,.37)
 },
 signatures(k,M){
  for(const [x,y,m] of [[-.56,.56,M.glass],[.56,.56,M.tint],[-.56,-.56,M.tint],[.56,-.56,M.deep]])k.slab(1,1,.22,.2,m,x,y,0)
  const r=new T.Shape()
  for(let i=0;i<=96;i++){const a=i/96*TAU,d=.55+.04*Math.cos(a*16);i?r.lineTo(d*Math.cos(a),d*Math.sin(a)):r.moveTo(d,0)}
  r.closePath()
  k.plate(r,M.metal,.1,.05,.6,-.5,.22)
  k.disc(.38,.08,M.tint,.6,-.5,.36,.03)
  k.pipe([[.44,-.5],[.55,-.62],[.78,-.36]],.43,.045,M.porcelain)
 },
 files(k,M){
  k.plate(roundPoly([[-1.36,-.9],[1.36,-.9],[1.36,.72],[-.12,.72],[-.4,1],[-1.36,1]],.1),M.deep,.12,.06,0,0,-.3)
  k.slab(2.3,1.55,.04,.08,M.porcelain,0,.02,-.14).rotation.z=.05
  k.slab(2.2,1.45,.04,.08,M.glass,0,-.04,-.05).rotation.z=-.06
  k.slab(2.72,1.36,.16,.16,M.tint,0,-.24,.14).rotation.x=.2
 },
 tools(k,M){
  k.slab(2.5,2.2,.16,.34,M.metal,0,0,-.24)
  k.slab(2.36,2.06,.14,.3,M.glass,0,0,-.08)
  ;[[-.68,.42],[0,-.38],[.68,.12]].forEach(([x,h])=>{
   k.slab(.14,1.55,.05,.07,M.dark,x,0,.02)
   k.slab(.52,.3,.2,.12,M.tint,x,h,.12)
   k.slab(.3,.05,.03,.025,M.porcelain,x,h,.235)
  })
 },
 storage(k,M){
  k.slab(2.2,2.5,.5,.3,M.metal,0,0,-.2)
  k.disc(1,.08,M.dark,0,.18,.08,.03)
  const g=.07
  for(const [a0,a1,m,d] of [[.3,2,M.tint,.2],[2,3.5,M.glass,.14],[3.5,4.9,M.porcelain,.1],[4.9,.3+TAU,M.deep,.16]])
   k.plate(sector(.26,.9,a0+g/2,a1-g/2),m,d,.025,0,.18,.12+d/2+.025)
  k.disc(.2,.34,M.metal,0,.18,.22)
  k.slab(.55,.08,.05,.04,M.tint,-.62,-.95,.07)
  for(const x of [.55,.78])k.ball(.06,M.dark,x,-.95,.06)
 },
 system(k,M){
  k.disc(1.22,.24,M.metal,0,0,-.1)
  k.disc(1.08,.1,M.glass,0,0,.06,.03)
  k.torus(.86,.06,1.5*Math.PI,M.dark,0,0,.13,-.25*Math.PI)
  k.torus(.86,.075,2.88,M.tint,0,0,.14,Math.PI/3)
  for(let i=0;i<9;i++){const a=(225-i*270/8)*Math.PI/180;k.slab(.05,.16,.04,.02,M.porcelain,Math.cos(a)*.64,Math.sin(a)*.64,.14).rotation.z=a-Math.PI/2}
  const a=Math.PI/3
  k.slab(.08,.78,.06,.035,M.porcelain,Math.cos(a)*.34,Math.sin(a)*.34,.2).rotation.z=a-Math.PI/2
  k.ball(.12,M.metal,0,0,.2)
  k.slab(.34,.3,.2,.06,M.metal,0,-1.3,-.1)
  k.slab(1.3,.2,.8,.08,M.metal,0,-1.5,-.1)
 },
 apps(k,M){
  for(const [x,y,z,m] of [[.42,.42,-.5,M.glass],[0,0,-.2,M.deep],[-.42,-.42,.1,M.tint]])k.slab(1.6,1.6,.22,.36,m,x,y,z)
  for(let i=-1;i<2;i++)for(let j=-1;j<2;j++)k.slab(.26,.26,.06,.08,M.porcelain,-.42+i*.4,-.42+j*.4,.24)
 }
}

function contactTexture(){
 // Квадрат-скругление: плато под основанием, затем быстрый спад. Значение — в RGB (alphaMap читает G).
 const n=128,cv=document.createElement('canvas');cv.width=cv.height=n
 const cx=cv.getContext('2d'),img=cx.createImageData(n,n)
 for(let y=0;y<n;y++)for(let x=0;x<n;x++){
  const u=Math.abs((x+.5)/n*2-1),w=Math.abs((y+.5)/n*2-1),d=Math.cbrt(u*u*u+w*w*w)
  const a=d<.6?1:Math.pow(Math.max(0,1-(d-.6)/.4),2),i=(y*n+x)*4
  img.data[i]=img.data[i+1]=img.data[i+2]=Math.round(a*255);img.data[i+3]=255
 }
 cx.putImageData(img,0,0)
 return new T.CanvasTexture(cv)
}

function envTexture(){
 const cv=document.createElement('canvas');cv.width=256;cv.height=128
 const c=cv.getContext('2d'),g=c.createLinearGradient(0,0,0,128)
 // Студия: светлый верх, тёмный горизонт для контраста на фасках, мягкий отсвет снизу.
 for(const [v,color] of [[0,'#ffffff'],[.34,'#c9cbd4'],[.5,'#7c7e8a'],[.6,'#3c3c46'],[1,'#55525e']])g.addColorStop(v,color)
 c.fillStyle=g;c.fillRect(0,0,256,128)
 // Софтбоксы: широкий спереди-слева и узкий контровой справа.
 c.fillStyle='rgba(255,255,255,.9)'
 for(const [x,y,w,h] of [[30,16,34,40],[84,26,10,44],[158,12,26,46]])c.fillRect(x,y,w,h)
 const t=new T.CanvasTexture(cv)
 t.mapping=T.EquirectangularReflectionMapping;t.colorSpace=T.SRGBColorSpace
 return t
}

function createScene(){
 const renderer=new T.WebGLRenderer({alpha:true,antialias:true,stencil:false,powerPreference:'low-power'})
 renderer.setClearColor(0x000000,0)
 renderer.shadowMap.enabled=true
 renderer.shadowMap.type=T.PCFShadowMap // мягкость задаёт shadow.radius
 // Карта теней перерисовывается только при смене позы/модели (draw), а не на каждом кадре:
 // изменение размера, тона или возврат окна не требуют прохода теней.
 renderer.shadowMap.autoUpdate=false
 renderer.toneMapping=T.NeutralToneMapping??T.ACESFilmicToneMapping
 const canvas=renderer.domElement
 canvas.setAttribute('aria-hidden','true')
 canvas.style.position='absolute';canvas.style.inset='0';canvas.style.visibility='hidden'

 const scene=new T.Scene(),camera=new T.PerspectiveCamera(FOV,1,.5,40)
 camera.position.set(0,3.2,10.4);camera.lookAt(0,1.1,0)
 scene.environment=envTexture()
 const hemi=new T.HemisphereLight(0xffffff,0x2a2633,.9);scene.add(hemi)
 const key=new T.DirectionalLight(0xffffff,2.7)
 key.position.set(-2.4,6,3);key.target.position.set(0,1,0)
 key.castShadow=true
 Object.assign(key.shadow.camera,{left:-2.6,right:2.6,top:2.6,bottom:-2.6,near:1,far:14})
 key.shadow.camera.updateProjectionMatrix()
 key.shadow.mapSize.set(1024,1024)
 key.shadow.radius=5;key.shadow.bias=-.0005;key.shadow.normalBias=.025
 scene.add(key,key.target)
 // Контровой свет окрашен тоном раздела; теней не даёт, поэтому лишнего прохода нет.
 const rim=new T.DirectionalLight(0xffffff,1.8);rim.position.set(3.4,2.2,-2.4);scene.add(rim)

 // Приёмник тени: прозрачная плоскость, тень гаснет к краям кадра, чтобы не обрезаться холстом.
 const floorGeo=new T.PlaneGeometry(7,7);floorGeo.rotateX(-Math.PI/2)
 const floorMat=new T.ShadowMaterial({opacity:.46,depthWrite:false})
 floorMat.onBeforeCompile=sh=>{
  sh.vertexShader='varying vec2 vFloor;\n'+sh.vertexShader.replace('#include <begin_vertex>','#include <begin_vertex>\nvFloor=position.xz;')
  sh.fragmentShader='varying vec2 vFloor;\n'+sh.fragmentShader.replace('#include <tonemapping_fragment>','gl_FragColor.a*=1.0-smoothstep(1.35,2.1,length(vFloor-vec2(.25,-.3)));\n#include <tonemapping_fragment>')
 }
 const floor=new T.Mesh(floorGeo,floorMat);floor.receiveShadow=true;floor.renderOrder=-3
 scene.add(floor)

 // Контактное затенение: плотное ядро у касания + короткий ореол. Повторяет поворот модели.
 const yaw=new T.Group(),pitch=new T.Group();yaw.add(pitch);scene.add(yaw)
 const contactGeo=new T.PlaneGeometry(1,1);contactGeo.rotateX(-Math.PI/2)
 const contactTex=contactTexture()
 const contactMat=o=>new T.MeshBasicMaterial({color:0x000000,alphaMap:contactTex,transparent:true,opacity:o,depthWrite:false,toneMapped:false})
 const core=new T.Mesh(contactGeo,contactMat(.8)),halo=new T.Mesh(contactGeo,contactMat(.3))
 core.position.y=.004;halo.position.y=.003;core.renderOrder=-1;halo.renderOrder=-2
 yaw.add(halo,core)

 const env={envMapIntensity:.7}
 const M={
  tint:new T.MeshPhysicalMaterial({...env,metalness:.05,roughness:.36,clearcoat:.7,clearcoatRoughness:.22}),
  deep:new T.MeshPhysicalMaterial({...env,metalness:.05,roughness:.42,clearcoat:.5,clearcoatRoughness:.3}),
  metal:new T.MeshStandardMaterial({metalness:.9,roughness:.27,envMapIntensity:1.15}),
  glass:new T.MeshPhysicalMaterial({metalness:0,roughness:.1,transparent:true,opacity:.46,clearcoat:1,clearcoatRoughness:.12,envMapIntensity:1.1}),
  porcelain:new T.MeshStandardMaterial({color:0xeeeef4,metalness:0,roughness:.34,envMapIntensity:.5}),
  dark:new T.MeshStandardMaterial({color:0x1d1e2a,metalness:.35,roughness:.42,envMapIntensity:.6})
 }

 let toneKey=''
 function applyTone(){
  const raw=getComputedStyle(document.body).getPropertyValue('--tone').trim()
  if(raw===toneKey)return
  toneKey=raw
  const c=new T.Color(66/255,122/255,255/255),v=raw.split(/[\s,/]+/).map(Number)
  if(v.length>=3&&v.slice(0,3).every(Number.isFinite))c.setRGB(v[0]/255,v[1]/255,v[2]/255,T.SRGBColorSpace)
  else if(raw)try{c.setStyle(raw,T.SRGBColorSpace)}catch{}
  const h={},S=T.SRGBColorSpace,cl=(x,a,b)=>Math.min(b,Math.max(a,x))
  c.getHSL(h,S)
  M.tint.color.setHSL(h.h,h.s*.86,cl(h.l,.46,.56),S)
  M.deep.color.setHSL(h.h,h.s*.72,cl(h.l*.5,.24,.32),S)
  M.glass.color.setHSL(h.h,h.s*.55,.86,S)
  M.metal.color.setHSL(h.h,h.s*.14,.86,S)
  rim.color.setHSL(h.h,h.s*.8,.72,S)
  hemi.groundColor.setHSL(h.h,h.s*.6,.24,S)
  const shade=new T.Color().setHSL(h.h,h.s*.6,.04,S)
  floorMat.color.copy(shade);core.material.color.copy(shade);halo.material.color.copy(shade)
 }

 function build(k){
  const root=new T.Group(),group=new T.Group();group.add(root)
  builders[k](kit(root),M)
  root.traverse(o=>{if(o.isMesh)o.castShadow=o.receiveShadow=true})
  group.updateMatrixWorld(true)
  const box=new T.Box3().setFromObject(root),size=box.getSize(new T.Vector3())
  root.scale.setScalar(Math.min(FIT_H/size.y,FIT_W/size.x,FIT_D/size.z))
  group.updateMatrixWorld(true);box.setFromObject(root)
  const c=box.getCenter(new T.Vector3())
  root.position.set(-c.x,-box.min.y,-c.z);group.updateMatrixWorld(true)
  // Пятно касания — по вершинам нижнего слоя модели.
  const v=new T.Vector3(),f={x0:Infinity,x1:-Infinity,z0:Infinity,z1:-Infinity}
  root.traverse(o=>{
   if(!o.isMesh)return
   const p=o.geometry.attributes.position
   for(let i=0;i<p.count;i++){
    v.fromBufferAttribute(p,i).applyMatrix4(o.matrixWorld)
    if(v.y<.14){f.x0=Math.min(f.x0,v.x);f.x1=Math.max(f.x1,v.x);f.z0=Math.min(f.z0,v.z);f.z1=Math.max(f.z1,v.z)}
   }
  })
  if(!Number.isFinite(f.x0)){box.setFromObject(root);Object.assign(f,{x0:box.min.x,x1:box.max.x,z0:box.min.z,z1:box.max.z})}
  return {group,foot:{x:(f.x0+f.x1)/2,z:(f.z0+f.z1)/2,w:Math.max(f.x1-f.x0,.25),d:Math.max(f.z1-f.z0,.2)}}
 }

 // LRU собранных сцен. Материалы общие, программы шейдеров остаются в кэше three,
 // поэтому вытеснение освобождает только геометрию, а повторная сборка — миллисекунды.
 const cache=new Map(),compiled=new Set()
 let current=null
 const release=g=>g.traverse(o=>{if(o.isMesh)o.geometry.dispose()})
 function remember(k,entry){
  cache.delete(k);cache.set(k,entry)
  for(const [old,e] of cache){
   if(cache.size<=CACHE_MAX)break
   if(e===current||e===entry)continue
   cache.delete(old);release(e.group)
  }
 }
 function mount(entry){
  if(current!==entry){if(current)pitch.remove(current.group);pitch.add(entry.group);current=entry}
  const {x,z,w,d}=entry.foot
  core.position.x=halo.position.x=x;core.position.z=halo.position.z=z
  core.scale.set(w/.75+.12,1,d/.75+.12)
  halo.scale.set(w*1.25+1,1,d*1.4+1)
 }

 // Состояние показа
 const motion=matchMedia('(prefers-reduced-motion: reduce)')
 const tilt={x:0,y:0,tx:0,ty:0},size={w:0,h:0,dpr:0},ptr={x:0,y:0,dirty:false}
 let stage=null,fallback=[],token=0,ready=false,lost=false,raf=0,last=0,shadowFor=null

 function resize(w,h){
  w=Math.round(w);h=Math.round(h)
  if(w<1||h<1)return false
  const dpr=Math.min(window.devicePixelRatio||1,MAX_DPR)
  if(w===size.w&&h===size.h&&dpr===size.dpr)return true
  Object.assign(size,{w,h,dpr})
  renderer.setPixelRatio(dpr);renderer.setSize(w,h,false)
  const a=w/h
  camera.aspect=a
  camera.fov=a>=1?FOV:2*Math.atan(Math.tan(FOV*Math.PI/360)/a)*180/Math.PI
  camera.updateProjectionMatrix()
  return true
 }
 function draw(){
  if(!ready||lost||!stage||!canvas.isConnected||document.hidden)return
  if(!resize(size.w,size.h))return
  const ry=REST_YAW+tilt.x*.55,rx=tilt.y*.16
  if(shadowFor!==current||yaw.rotation.y!==ry||pitch.rotation.x!==rx){
   yaw.rotation.y=ry;pitch.rotation.x=rx;shadowFor=current
   renderer.shadowMap.needsUpdate=true // three сбрасывает флаг после прохода теней
  }
  try{renderer.render(scene,camera)}catch(e){fail(e)}
 }
 // Указатель читается один раз за кадр: pointermove приходит чаще кадров (мыши 500–1000 Гц),
 // а getBoundingClientRect в обработчике — лишняя принудительная раскладка на каждое событие.
 function aim(){
  ptr.dirty=false
  const r=stage?.getBoundingClientRect()
  if(!r||!r.width||!r.height)return
  const c=x=>Math.max(-.5,Math.min(.5,x))
  tilt.tx=c((ptr.x-r.left)/r.width-.5);tilt.ty=c((ptr.y-r.top)/r.height-.5)
 }
 function frame(now){
  raf=0
  if(last&&now-last<MIN_FRAME_MS){request();return} // 120 Гц: рисуем через кадр
  if(ptr.dirty)aim()
  const dt=last?Math.min((now-last)/1000,.1):1/60,k=1-Math.exp(-dt*9)
  last=now
  tilt.x+=(tilt.tx-tilt.x)*k;tilt.y+=(tilt.ty-tilt.y)*k
  const moving=Math.abs(tilt.tx-tilt.x)+Math.abs(tilt.ty-tilt.y)>.0005
  if(!moving){tilt.x=tilt.tx;tilt.y=tilt.ty;last=0}
  draw()
  if(moving)request()
 }
 function request(){if(!raf&&ready&&!lost&&!motion.matches&&!document.hidden)raf=requestAnimationFrame(frame)}
 function halt(){if(raf)cancelAnimationFrame(raf);raf=0;last=0}

 function onMove(e){
  if(motion.matches||!stage)return
  ptr.x=e.clientX;ptr.y=e.clientY;ptr.dirty=true
  request()
 }
 function onLeave(){ptr.dirty=false;tilt.tx=tilt.ty=0;request()}

 const ro=new ResizeObserver(entries=>{
  for(const e of entries)if(e.target===stage&&resize(e.contentRect.width,e.contentRect.height))draw()
 })

 function bindStage(next){
  if(stage){stage.removeEventListener('pointermove',onMove);stage.removeEventListener('pointerleave',onLeave);ro.unobserve(stage)}
  stage=next;fallback=[]
  halt();tilt.x=tilt.y=tilt.tx=tilt.ty=0;ptr.dirty=false
  if(!stage)return
  fallback=[...stage.childNodes].filter(n=>n!==canvas)
  stage.addEventListener('pointermove',onMove);stage.addEventListener('pointerleave',onLeave)
  ro.observe(stage)
  const r=stage.getBoundingClientRect();resize(r.width,r.height)
 }
 function restoreIcon(){
  canvas.style.visibility='hidden'
  if(stage&&canvas.parentNode===stage)stage.replaceChildren(...fallback)
  else canvas.remove()
 }
 function reveal(){
  if(!stage)return
  canvas.style.visibility=''
  stage.replaceChildren(canvas)
 }
 function fail(e){
  console.warn('LSScene: 3D недоступно, остаётся значок',e)
  ready=false;halt();restoreIcon()
 }

 function pick(){
  const d=document.body.dataset
  if(d.scene)return d.scene
  const n=Number(d.page)
  return d.page!==''&&Number.isInteger(n)&&n>=0&&n<pageKeys.length?pageKeys[n]:null
 }

 async function load(k,t){
  try{
   let entry=cache.get(k)
   if(!entry){
    // Сборку геометрии выносим из обработчика scenechange: интерфейс успевает отрисоваться со значком.
    await new Promise(r=>setTimeout(r,0))
    if(t!==token)return
    entry=cache.get(k)||build(k)
   }
   if(t!==token)return
   mount(entry);remember(k,entry)
   if(!compiled.has(k)){
    if(renderer.compileAsync)await renderer.compileAsync(scene,camera);else renderer.compile(scene,camera)
    if(t!==token||lost)return
    compiled.add(k)
   }
   ready=true;draw()
   if(ready&&t===token)reveal()
  }catch(e){if(t===token)fail(e);else console.warn('LSScene:',e)}
 }

 function show(){
  const t=++token
  ready=false;halt()
  const next=document.querySelector('.stage'),k=pick()
  if(next!==stage)bindStage(next)
  if(!stage||lost)return
  if(!Object.hasOwn(builders,k)){restoreIcon();return}
  applyTone()
  canvas.style.visibility='hidden'
  if(canvas.parentNode!==stage)stage.append(canvas)
  load(k,t)
 }

 canvas.addEventListener('webglcontextlost',e=>{
  e.preventDefault();lost=true;ready=false;halt();compiled.clear()
  canvas.style.visibility='hidden'
  if(stage)stage.replaceChildren(...fallback,canvas) // значок виден, холст ждёт восстановления
 })
 canvas.addEventListener('webglcontextrestored',()=>{lost=false;shadowFor=null;size.w=size.h=size.dpr=0;const s=stage;stage=null;if(s?.isConnected)show()})
 motion.addEventListener('change',()=>{halt();tilt.x=tilt.y=tilt.tx=tilt.ty=0;ptr.dirty=false;draw()})
 // Скрытое/свёрнутое окно: цикл стоит; при возврате — один кадр (мог смениться размер).
 document.addEventListener('visibilitychange',()=>{if(document.hidden)halt();else draw()})
 window.addEventListener('pagehide',()=>{
  halt();ro.disconnect();bindStage(null)
  for(const e of cache.values())release(e.group)
  cache.clear()
  for(const x of [floorGeo,contactGeo,contactTex,scene.environment,floorMat,core.material,halo.material,...Object.values(M)])x?.dispose()
  renderer.dispose()
 })
 window.addEventListener('scenechange',show)
 show()
}

try{createScene()}catch(e){console.warn('LSScene: WebGL недоступен, остаются значки',e)}
