import * as T from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { group, oval, createCat } from './cat.js';

export const presets=[
  {fur:'#ffa04c',hat:'none',outfit:'none',room:'mint',ears:100},
  {fur:'#ffb999',hat:'berry',outfit:'peach',room:'rose',ears:82},
  {fur:'#a4c8ef',hat:'crown',outfit:'ocean',room:'blue',ears:117},
];
export function validate(d) {
  if(!d || typeof d.fur!=='string'||!/^#[0-9a-f]{6}$/i.test(d.fur)||
    !['none','berry','crown'].includes(d.hat)||!['none','ocean','peach'].includes(d.outfit)||
    !['rose','mint','blue'].includes(d.room)||!Number.isInteger(d.ears)||d.ears<70||d.ears>135)
    throw Error('作品参数不符合要求');
  return {fur:d.fur,hat:d.hat,outfit:d.outfit,room:d.room,ears:d.ears};
}
function box(parent,color,x,y,z,w,h,d,r=.06) {
  const m=new T.Mesh(new RoundedBoxGeometry(w,h,d,3,r),new T.MeshStandardMaterial({color}));
  parent.add(m);m.position.set(x,y,z);return m;
}
function dye(cat){
  const coat=new T.MeshStandardMaterial({roughness:.82});
  cat.root.traverse(m=>{
    if(m.material?.color?.getHex()===0xffa04c)m.material=coat;
  });
  const tail=cat.tail[0].parent.geometry.attributes.color;
  const rows=[];
  for(let i=0;i<tail.count;i++)if(new T.Color().fromBufferAttribute(tail,i).getHex()===0xffa04c)rows.push(i);
  return color=>{
    coat.color.set(color);
    for(const i of rows)tail.setXYZ(i,coat.color.r,coat.color.g,coat.color.b);
    tail.needsUpdate=true;
  };
}

export function studio(scene,cat) {
  const paint=dye(cat);
  const guest=createCat(scene);
  guest.tongue.visible=false;
  const guestPaint=dye(guest);
  guest.root.visible=false;
  guest.root.scale.setScalar(.89);
  const berry=group(cat.head,0,1,0), crown=group(cat.head,0,1,0);
  oval(berry,'#f25460',0,0,0,.58,.21,.57);
  oval(berry,'#458b52',.06,.22,0,.14,.055,.07).rotation.z=.48;
  oval(crown,'#efa227',0,0,0,.44,.16,.39);
  for(let i=-1;i<=1;i++){
    const spire=new T.Mesh(new T.ConeGeometry(.16,i?.36:.52,12),new T.MeshStandardMaterial({color:'#ffba32'}));
    crown.add(spire);spire.position.set(i*.27,.19,0);
    oval(crown,'#fff291',i*.27,i?.36:.45,0,.065);
  }
  const sweater=oval(cat.body,'#ec6466',0,-.043,0,.847,.982,.79);
  sweater.material=sweater.material.clone();
  const badge=oval(cat.body,'#fff2ce',0,-.26,.79,.14,.14,.026);
  const room=group(scene);
  const floor=box(room,'#ddac78',0,-.29,-1,9,.44,5,.2);
  const wall=box(room,'#a2d2bd',0,2.27,-3.22,8.94,4.95,.23,.22);
  for(let i=-4;i<5;i++)box(room,'#eac297',i,-.08,-1,.982,.09,4.9);
  oval(room,'#fff4d6',0,.01,0,2.65,.056,1.4);
  box(room,'#ffedc6',0,3,-3,2.63,2.34,.17);
  box(room,'#91d4ed',0,3,-2.88,2.37,2.08,.09);
  oval(room,'#ffe08c',.65,3.55,-2.8,.29,.29,.046);
  box(room,'#fff6db',0,3,-2.7,.09,2.14,.13);
  box(room,'#fff6db',0,3,-2.7,2.42,.09,.13);
  const bed=group(room,-2.96,0,-1.35);
  box(bed,'#bf7853',0,.24,0,2.45,.52,1.65,.17);
  box(bed,'#fff3d3',0,.6,0,2.38,.27,1.62,.12);
  const quilt=box(bed,'#f5a496',.27,.79,0,1.81,.27,1.63,.12);
  box(bed,'#fffaf0',-.84,.87,0,.57,.31,1.24,.13);
  const desk=group(room,2.95,0,-1.63);
  for(const side of [-1,1])box(desk,'#aa6847',side*.85,.6,0,.14,1.26,1);
  box(desk,'#fff3d1',0,1.28,0,2.36,.18,1.27);
  for(let i=0;i<4;i++)box(desk,['#fc8064','#3f9996','#f8ce63','#7a9ab1'][i],-.76+i*.2,1.72,0,.182,.74,.61);
  box(desk,'#e98558',.6,1.59,0,.54,.5,.56);
  for(let i=-1;i<2;i++)oval(desk,'#50a875',.6+i*.24,2,0,.145,.41,.134).rotation.z=-i*.7;
  const shelf=box(room,'#b97650',-2.94,2.61,-2.85,2.21,.14,.54);
  for(let i=0;i<3;i++)box(room,['#178b85','#ef986c','#ffda81'][i],-3.5+i*.28,3,-2.8,.244,.7,.35);
  const work=group(scene,0,.05,1.03);
  box(work,'#416d80',0,.24,0,1.63,.13,.85);
  box(work,'#58839c',0,.74,.39,1.62,1.06,.12);
  oval(work,'#d6fff5',0,.74,.466,.119,.119,.019);
  const gift=group(scene);
  box(gift,'#fb6960',0,0,0,.63,.62,.63);
  box(gift,'#ffdf84',0,0,0,.12,.66,.68);
  for(const s of [-1,1])oval(gift,'#ffdf84',s*.11,.36,0,.156,.078,.09).rotation.z=s*.44;
  const book=group(scene,0,1,1);
  for(const s of [-1,1])box(book,'#379791',s*.33,0,0,.68,.75,.09).rotation.y=-s*.38;
  const shared=[gift,book,work,room];
  shared.forEach(o=>o.visible=false);
  function apply(d){
    paint(d.fur);berry.visible=d.hat==='berry';crown.visible=d.hat==='crown';
    sweater.visible=badge.visible=d.outfit!=='none';
    sweater.material.color.set(d.outfit==='ocean'?'#438da7':'#ed786e');
    for(const ear of cat.ears)ear.scale.y=d.ears/100;
    wall.material.color.set({mint:'#9cd4bc',rose:'#f5c2bf',blue:'#9ec5ec'}[d.room]);
    quilt.material.color.set({mint:'#f5a496',rose:'#a695d5',blue:'#60a695'}[d.room]);
  }
  const areas=new Map([[desk,'read'],[bed,'nap'],[shelf,'read'],[floor,'run']]);
  function furniture(ray){
    if(!room.visible)return;
    let part=ray.intersectObject(room,true)[0]?.object;
    while(part&&!areas.has(part))part=part.parent;
    return areas.get(part);
  }
  return {guest,guestPaint,room,apply,furniture,work,book,gift};
}
