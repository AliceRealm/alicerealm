import * as T from 'three';

export function group(parent,x=0,y=0,z=0) {
  const g=new T.Group();
  parent.add(g);
  g.position.set(x,y,z);
  return g;
}

const sphere=new T.SphereGeometry(1,40,28);
const paints=new Map();
function material(color) {
  if (!paints.has(color)) paints.set(color,new T.MeshStandardMaterial({
    color,roughness:color===eye ? .18 : .74,
  }));
  return paints.get(color);
}
function mesh(parent,geo,color,x,y,z) {
  const m=new T.Mesh(geo,material(color));
  parent.add(m);
  m.position.set(x,y,z);
  return m;
}
export function oval(parent,color,x,y,z,a,b=a,c=a) {
  const m=mesh(parent,sphere,color,x,y,z);
  m.scale.set(a,b,c);
  return m;
}
function stroke(parent,color,r,points) {
  const path=new T.CatmullRomCurve3(points.map(v=>new T.Vector3(...v)));
  return mesh(parent,new T.TubeGeometry(path,16,r,8),color,0,0,0);
}
const fur='#ffa04c', cream='#fff2d7', caramel='#cc5a21', pink='#ff9183',
  eye='#39232a', jade='#159b91', gold='#ffb522';

function earPiece(parent,color,width,height,depth,z) {
  const shape=new T.Shape();
  shape.moveTo(-width,0);
  shape.quadraticCurveTo(-width*.6,height*.86,0,height);
  shape.quadraticCurveTo(width*.58,height*.94,width,0);
  shape.closePath();
  const bevel=width*.25;
  return mesh(parent,new T.ExtrudeGeometry(shape,{depth,bevelThickness:bevel,
    bevelSize:bevel,bevelSegments:6,curveSegments:18}),color,0,0,z);
}

// Bind one continuous striped surface to a chain of independently animated bones.
function createTail(body) {
  const bones=[], step=.13, count=20, length=step*(count-1);
  const geo=new T.CapsuleGeometry(.17,length,8,24,76);
  geo.translate(0,length/2,0);
  const indices=[], weights=[], colors=[];
  for(let i=0;i<geo.attributes.position.count;i++){
    const t=T.MathUtils.clamp(geo.attributes.position.getY(i)/step,0,count-1);
    const joint=Math.floor(t), blend=t-joint;
    indices.push(joint,Math.min(count-1,joint+1),0,0);
    weights.push(1-blend,blend,0,0);
    const color=new T.Color(t>16.5 ? cream : t%6<2 ? caramel : fur);
    colors.push(color.r,color.g,color.b);
  }
  geo.setAttribute('skinIndex',new T.Uint16BufferAttribute(indices,4));
  geo.setAttribute('skinWeight',new T.Float32BufferAttribute(weights,4));
  geo.setAttribute('color',new T.Float32BufferAttribute(colors,3));
  const tail=new T.SkinnedMesh(geo,new T.MeshStandardMaterial({vertexColors:true}));
  tail.position.set(.34,-.5,-.45);
  body.add(tail);
  tail.userData.zone='tail';
  for(let i=0;i<count;i++){
    const bone=new T.Bone();
    bone.position.y=i ? step : 0;
    (bones[i-1]??tail).add(bone);
    bones.push(bone);
  }
  tail.updateWorldMatrix(true,true);
  tail.bind(new T.Skeleton(bones));
  // The animated bounds differ from the vertical bind pose.
  tail.frustumCulled=false;
  return bones;
}

export function createCat(scene) {
  const root=group(scene), body=group(root,0,1.08), head=group(body,0,1.12,.04);
  body.userData.zone='body';
  head.userData.zone='head';
  oval(body,fur,0,0,0,.8,.95,.66);
  oval(body,cream,0,-.08,.38,.58,.72,.33);
  const arms=[],legs=[],ears=[],eyes=[];
  const tail=createTail(body);
  oval(head,fur,0,0,0,1.19,.997,.95);
  oval(head,cream,0,-.31,.165,1.098,.685,.81);
  for(let j=-1;j<=1;j++) {
    const stripe=oval(head,caramel,j*.28,.76,j===0?.612:.57,.085,j===0?.257:.207,.064);
    stripe.rotation.x=-.81;
    stripe.rotation.z=j*.22;
  }
  for(const s of [-1,1]) {
    const ear=group(head,s*.73,.57,-.04);
    ear.userData.zone=s<0?'leftEar':'rightEar';
    earPiece(ear,fur,.354,.69,.22,-.12);
    earPiece(ear,pink,.213,.455,.055,.176).position.y=.043;
    ears.push(ear);
    const leg=group(root,s*.415,.58,0);
    leg.userData.zone='paw';
    oval(leg,fur,0,-.126,0,.31,.385,.32);
    oval(leg,cream,0,-.34,.15,.343,.245,.43);
    for(const dx of [-.08,.08]) oval(leg,'#efc491',dx,-.35,.565,.014,.056,.012);
    legs.push(leg);
    const arm=group(body,s*.66,.14,.12);
    arm.userData.zone='paw';
    oval(arm,fur,0,-.27,.06,.222,.402,.235);
    oval(arm,cream,0,-.56,.09,.235,.224,.24);
    oval(arm,pink,0,-.739,.098,.112,.04,.09);
    arms.push(arm);
    const socket=group(head,s*.448,.046,.88);
    socket.rotation.y=s*.32;
    const pupil=group(socket);
    oval(pupil,eye,0,0,0,.137,.181,.084);
    oval(pupil,'#ffffff',-.035,.065,.074,.043);
    oval(pupil,'#f8d699',.037,-.068,.076,.018);
    const lid=stroke(socket,eye,.023,[[-.13,0,.04],[0,.066,.065],[.13,0,.04]]);
    eyes.push({pupil,lid});
    oval(head,'#ff9b83',s*.704,-.174,.766,.154,.078,.033).rotation.y=s*.68;
    for(let j=0;j<2;j++) {
      stroke(head,'#99552d',.012,[[s*.813,-.23-j*.105,.657],[s*1.05,-.184-j*.156,.65],[s*1.31,-.135-j*.237,.58]]);
      oval(head,caramel,s*1.013,.21+j*.154,.337,.112,.04,.073).rotation.y=s*.52;
    }
    stroke(head,eye,.018,[[0,-.228,.998],[s*.085,-.298,1],[s*.172,-.244,.986]]);
  }
  oval(head,'#804141',0,-.174,.993,.085,.055,.055);
  const tongue=oval(head,'#ed766b',0,-.32,.985,.074,.092,.03);
  const collar=mesh(body,new T.TorusGeometry(.64,.11,18,60),jade,0,.365,0);
  collar.rotation.x=Math.PI/2;
  const charm=group(body,0,.305,.75);
  oval(charm,gold,0,-.095,0,.17,.17,.115);
  oval(charm,'#fff1a0',-.052,-.045,.096,.032);
  oval(charm,'#955024',0,-.15,.11,.023,.056,.014);
  for(const s of [-1,1]) oval(body,jade,s*.193,.27,.673,.235,.127,.103).rotation.z=s*.34;
  return {root,body,head,ears,eyes,arms,legs,tail,charm,tongue};
}

export function createToys(scene) {
  const ball=group(scene);
  oval(ball,'#ef6266',0,0,0,.264);
  for(const a of [-.65,.65]){
    const ring=mesh(ball,new T.TorusGeometry(.26,.017,10,42),cream,0,0,0);
    ring.rotation.y=a;
  }
  const fish=group(scene);
  oval(fish,jade,0,0,0,.36,.202,.154);
  for(const s of [-1,1]) oval(fish,'#57bdb3',.37,s*.081,0,.17,.087,.076).rotation.z=s*.56;
  oval(fish,eye,-.179,.04,.137,.032);
  for(const x of [0,.104]) oval(fish,cream,x,0,.148,.024,.108,.015).rotation.z=-.25;
  fish.visible=ball.visible=false;
  return {ball,fish};
}
