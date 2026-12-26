import {modelPicker} from './model.js';
import {studio} from './studio.js';
import {life} from './life.js';
import {direct,interpret,isPair,socialAction} from './director.js';
import * as T from 'three';
import {createCat,createToys} from './cat.js';

const $=id=>document.getElementById(id);
const canvas=$('world');
const renderer=new T.WebGLRenderer({canvas,antialias:true,alpha:true});
const scene=new T.Scene(),camera=new T.OrthographicCamera(-6,6,4,-4,.1,70);
const cat=createCat(scene),toys=createToys(scene);
const keepModel=modelPicker(cat,text=>$('notice').textContent=text);
const world=studio(scene,cat),directFrame=direct(world,cat,scene);
let started=0,plan=[],ambient='idle',livePair=false,reduced=false,speed=1,muted=false,sizeScale=1;
let mind;
const embedded=window.parent!==window;
document.documentElement.classList.toggle('compact',embedded);
scene.add(new T.HemisphereLight(0xfffaf2,0xffdbcd,1.86));
for(const [x,y,z,power,color] of [[-4,7,4,2.1,0xfff3e3],[3,3,-5,2.55,0xfff9dc],[4,2,4,.58,0xdcfaff]]){
  const light=new T.DirectionalLight(color,power);
  light.position.set(x,y,z);
  scene.add(light);
}
function shadow(radius) {
  const c=document.createElement('canvas'); c.width=c.height=128;
  const g=c.getContext('2d'),fade=g.createRadialGradient(64,64,1,64,64,64);
  fade.addColorStop(0,'#66390966');fade.addColorStop(.53,'#63381829');fade.addColorStop(1,'#64391000');
  g.fillStyle=fade;g.fillRect(0,0,128,128);
  const mesh=new T.Mesh(new T.PlaneGeometry(radius*2,radius*.43),
    new T.MeshBasicMaterial({map:new T.CanvasTexture(c),transparent:true,depthWrite:false}));
  scene.add(mesh);
  mesh.position.z=-.55;
  return mesh;
}
const shade=shadow(1.65),toyShade=shadow(.58);
const clamp=T.MathUtils.clamp, damp=T.MathUtils.damp, sin=Math.sin;
let stride=0;
let unit,limit,floor,now=0,x=0,y=0,vx=0,vy=0,land=0,turn=0,walk=0;
let mode='idle',until=0,target=0,next=5,blink=2,eyeClose=0,lean=0;
let heldToy=null, catches=0, jump=0, pawSide=1;
let grab=null,mouse=null,zone='',earSide=0,strokeTime=0,hideAt=0,emitAt=0;
const labels={read:'查阅资料',work:'正在工作',think:'思考中',done:'完成啦',ask:'等待确认',visit:'好友陪伴',chase:'你追我赶',hug:'抱一抱',share:'分享礼物',collab:'一起工作',five:'击掌',jump:'跳一跳',idle:'自在发呆',walk:'散散步',run:'来找你啦',nap:'正在打盹',pet:'好舒服呀',
  ear:'耳朵痒痒',paw:'击个掌吧',hold:'被提起来啦',air:'腾空中',ball:'追小球',fish:'开饭啦',eat:'嚼嚼嚼',stretch:'伸个懒腰',tail:'尾巴被发现啦',spin:'转个身'};
function state(name,seconds=0) {
  const wasPair=isPair(mode);
  mode=name;started=now;until=now+seconds;
  if(wasPair!==isPair(mode)){x=target=0;resize();window.onPairModeChange?.(isPair(mode));}
  if(['eat','pet','paw'].includes(mode))mind?.reward(now,mode);
  heldToy=null;
  canvas.removeAttribute('data-held');
  $('hint').textContent=['ball','fish'].includes(name)
    ? '按住玩具左右移动，逗橘子追着跑 · 松开让它接住'
    : '摸摸头和耳朵 · 拖动身体提起或轻抛 · 双击空地让橘子跑过去';
  if(name!=='pet')eyeClose=0;
  $('state').textContent=labels[name];
  $('state').dataset.mode=mode;
  $('nap').setAttribute('aria-pressed',String(name==='nap'));
  $('nap').querySelector('span').textContent=name==='nap'?'醒来':'睡觉';
  if(name==='idle')next=now+5+Math.random()*5;
  if(!['ball','fish','eat'].includes(name))toys.ball.visible=toys.fish.visible=false;
  if(name!=='hold')grab=null;
  if(!['air','hold'].includes(name)) {vx=vy=0;y=0;}
  $('bubble').hidden=true;
}
function say(text,duration=1.65) {
  if(muted)return;
  $('bubble').textContent=text;$('bubble').hidden=false;hideAt=now+duration;
}
function effect(symbol='♥') {
  if(reduced||muted)return;
  const el=document.createElement('i');
  el.textContent=symbol;
  el.style.left=clamp(innerWidth/2+(x+.6+Math.random()*.64)*unit,10,innerWidth-35)+'px';
  el.style.top=Math.max(48,floor-(y+3.0)*unit)+'px';
  $('fx').appendChild(el);setTimeout(()=>el.remove(),1300);
}
function resize(){
  // A hidden WebView iframe can initially be 0 x 0. Never clamp positions against NaN.
  if (!innerWidth || !innerHeight) return;
  floor=innerHeight*.742;
  unit=Math.min(innerHeight*(world.room.visible?.122:.152),innerWidth/(world.room.visible?9.45:isPair(mode)?8.35:4.29))*sizeScale;
  const half=innerWidth/(2*unit);
  limit=Math.min(world.room.visible?2.66:Infinity,Math.max(.32,half-1.95));
  camera.left=-half;camera.right=half;
  camera.top=floor/unit;camera.bottom=(floor-innerHeight)/unit;
  camera.position.set(0,2.7,20);camera.lookAt(0,0,0);camera.updateProjectionMatrix();
  renderer.setPixelRatio(Math.min(devicePixelRatio,2));renderer.setSize(innerWidth,innerHeight,false);
  x=clamp(x,-limit,limit);target=clamp(target,-limit,limit);
}
resize();addEventListener('resize',resize);
const ray=new T.Raycaster();
function hit(e){
  ray.setFromCamera({x:e.clientX/innerWidth*2-1,y:1-e.clientY/innerHeight*2},camera);
  const tail=cat.tail[0].parent;
  tail.computeBoundingSphere();
  tail.computeBoundingBox();
  let node=ray.intersectObject(cat.root,true)[0]?.object;
  while(node&&!node.userData.zone)node=node.parent;
  return node?.userData.zone||'';
}
function pet(){
  state('pet',2.2);say(mind.memory.bond>=20?'最喜欢你了！':'呼噜呼噜…');effect();eyeClose=now+2;
}
function interact(part){
  if(part==='head')return pet();
  if(part.endsWith('Ear')){earSide=part==='leftEar'?-1:1;state('ear',1.4);say('痒痒！');}
  else if(part==='tail'){state('tail',1.6);say('抓不到我～');}
  else {state('paw',1.3);effect('✦');}
}
canvas.addEventListener('pointerdown',e=>{
  if(e.button!==0||!e.isPrimary)return;
  if(livePair)return;
  plan=[];
  zone=hit(e);
  if(!zone){
    const item=world.furniture(ray);
    if(item==='read'||item==='nap'){perform(item);return;}
    if(item==='run'){target=clamp((e.clientX-innerWidth/2)/unit,-limit,limit);state('run');return;}
  }
  if(mode==='ball'||mode==='fish'){
    const toy=toys[mode];
    const dx=(e.clientX-innerWidth/2)/unit-bx,dy=(floor-e.clientY)/unit-by+.15;
    if(ray.intersectObject(toy,true).length || Math.hypot(dx,dy)<.55){
      releaseAt=0;
      heldToy={id:e.pointerId,time:e.timeStamp};
      canvas.setPointerCapture(e.pointerId);
      canvas.dataset.held=mode;
      bvy=bvx=0;zone='';return;
    }
  }
  if(!zone)return;
  canvas.setPointerCapture(e.pointerId);
  if(embedded && window.dragPet && !e.shiftKey){
    grab={id:e.pointerId,sx:e.screenX,sy:e.screenY,dx:e.clientX-x*unit,dy:e.clientY+y*unit,time:e.timeStamp,moved:false,zone};
    return;
  }
  if(zone!=='body'){
    interact(zone);strokeTime=now;return;
  }
  grab={id:e.pointerId,sx:e.screenX,sy:e.screenY,dx:e.clientX-x*unit,dy:e.clientY+y*unit,time:e.timeStamp,moved:false,zone};
  state('hold');turn=0;vx=vy=0;
});
canvas.addEventListener('pointermove',e=>{
  if(!e.isPrimary)return;
  mouse={x:(e.clientX-innerWidth/2)/unit,y:(floor-e.clientY)/unit,time:now};
  if(heldToy?.id===e.pointerId){
    const dt=Math.max(.016,(e.timeStamp-heldToy.time)/1000);
    const nextX=clamp(mouse.x,-limit-.58,limit+.58);
    const nextY=clamp(mouse.y+.15,.27,floor/unit-.4);
    bvx=clamp((nextX-bx)/dt,-5,5);bvy=clamp((nextY-by)/dt,-5,4);
    heldToy.time=e.timeStamp;
    bx=nextX;by=nextY;
    return;
  }
  if(grab&&grab.id===e.pointerId){
    if(embedded && window.dragPet && (grab.desktop || !e.shiftKey)){
      const dx=e.screenX-grab.sx,dy=e.screenY-grab.sy;
      if(grab.desktop || Math.hypot(dx,dy)>5){
        grab.desktop=grab.moved=true;
        grab.sx=e.screenX;grab.sy=e.screenY;
        grab.time=e.timeStamp;
        window.dragPet(dx,dy);
      }
      return;
    }
    const nx=clamp((e.clientX-grab.dx)/unit,-limit,limit);
    const ny=clamp((grab.dy-e.clientY)/unit,0,Math.max(.3,floor/unit-3.85));
    const dt=Math.max(.012,(e.timeStamp-grab.time)/1000);
    vx=clamp(.42*vx+.58*(nx-x)/dt,-8,8);vy=clamp(.42*vy+.58*(ny-y)/dt,-7,5);
    grab.moved||=Math.abs(nx-x)+Math.abs(ny-y)>.018;
    grab.time=e.timeStamp;x=nx;y=ny;
  }else if(e.buttons===1&&zone==='head'&&now-strokeTime>.38&&hit(e)==='head'){
    pet();strokeTime=now;
  }
});
function release(e){
  zone='';
  if(heldToy?.id===e.pointerId){
    if(e.timeStamp-heldToy.time>90)bvx=bvy=0;
    heldToy=null;
    canvas.removeAttribute('data-held');
    return;
  }
  if(!grab||grab.id!==e.pointerId)return;
  const released=grab;
  grab=null;
  if(released.desktop){if(mode==='hold')state('idle');return;}
  if(!released.moved){interact(released.zone||'paw');return;}
  if(e.timeStamp-released.time>90||e.type==='pointercancel')vx=vy=0;
  state('air');
}
for(const event of ['pointerup','pointercancel','lostpointercapture'])canvas.addEventListener(event,release);
canvas.addEventListener('dblclick',e=>{
  if(embedded && window.openPetChat && (!world.room.visible || hit(e))){window.openPetChat();return;}
  if(livePair||hit(e))return;
  target=clamp((e.clientX-innerWidth/2)/unit,-limit,limit);state('run');
});
$('pet').onclick=pet;
$('turn').onclick=()=>{state('spin',2);turn=0;};
$('nap').onclick=()=>state(mode==='nap'?'stretch':'nap',1.5);
$('reset').onclick=()=>{x=0;turn=0;land=0;eyeClose=0;mouse=null;state('idle');};
let releaseAt=0;
let bx=0,by=0,bvx=0,bvy=0;
function toy(kind){
  state(kind);toys[kind].visible=true;
  catches=0;releaseAt=now+1.35;
  say('拖着它逗我玩吧！',1.4);
  const sign=x>0?-1:1;
  bx =sign*Math.min(limit+.65,3.75);by=3.65;bvx=-sign*.95;bvy=0;
}
$('ball').onclick=()=>toy('ball');$('fish').onclick=()=>toy('fish');

function perform(action){
  if(livePair){say('请先结束好友互动');return;}
  plan=[];
  if(action==='demo'){
    plan=['read','work','ask','done'];
    action='think';
  }
  if(action==='nap')return state('nap');
  if(isPair(action))world.guestPaint('#99cbed');
  if(action==='jump'){vy=6;state('air');return;}
  if(['read','work','ask','think','done'].includes(action)){state(action,2.6);say(labels[action]);return;}
  state(action,isPair(action)?(action==='visit'?300:7):1.55);
}
mind=life(world,perform);
window.petBridge={
  canRoam:retrying=>(mode==='idle'||(retrying&&['think','ask','work','read'].includes(mode)))&&!livePair&&!grab&&!heldToy&&!world.room.visible&&$('panel').hidden,
  stride(direction){stride=direction;},
  settings(p){
    reduced=p?.motion==='reduced';
    speed=p?.animationSpeed||1;
    muted=!!p?.agentDoNotDisturb;
    sizeScale=p?.size==='small'?0.78:p?.size==='large'?1.14:1;
    resize();
  },
  wardrobe(patch){return mind.setDesign(patch);},
  getWardrobe(){return {design:mind.memory.design,personality:mind.memory.personality,room:mind.memory.room};},
  perform(action){
    switch(action){
      case 'pet': pet(); break;
      case 'spin': state('spin',2); turn=0; break;
      case 'ball': toy('ball'); break;
      case 'fish': toy('fish'); break;
      case 'reset':
      case 'idle': x=0; turn=0; land=0; eyeClose=0; mouse=null; state('idle'); break;
      case 'room': mind.setRoom(!world.room.visible); break;
      case 'wardrobe': mind.openWardrobe(); break;
      case 'nap': state(mode==='nap'?'stretch':'nap',1.5); break;
      default: perform(action); break;
    }
  },
  pose(pose,status){
    ambient=interpret(pose,status);
    if(livePair||grab||heldToy)return;
    if(ambient==='idle'&&['nap','visit','hug','chase','share','collab','air','eat','ball','fish'].includes(mode))return;
    plan=[];
    state(ambient,['done','paw'].includes(ambient)?2:0);
  },
  pair(data){
    livePair=!!data;
    plan=[];
    if(!data){state(ambient,ambient==='done'?2:0);return;}
    world.guestPaint({'ginger-cat':'#ffa04c','mint-bunny':'#a8dec9','realm-night':'#495eae'}[data.id]||'#99cbed');
    const action=data.visit?'visit':socialAction(data.event,data.beat);
    if(mode!==action)state(action);
    if(data.message)say(data.message,2);
  }
};
function step(dt){
  now+=dt;
  if(now>hideAt)$('bubble').hidden=true;
  mind.tick(now,mode);
  if(mode==='idle'&&!stride&&!reduced&&now>next&&$('panel').hidden){
    const choice=mind.choose();
    if(choice==='ball')toy(choice);
    else if(choice==='walk'||choice==='run'){target=(x>0?-1:1)*Math.min(limit,1.1+Math.random()*1.8);state(choice);}
    else if(choice==='nap')state('nap',30);
    else perform(choice);
  }
  if(until>started&&now>=until){
    if(mode==='eat')effect();
    if(plan.length){const action=plan.shift();state(action,2.6);say(labels[action]);}
    else state(['done','paw'].includes(ambient)?'idle':ambient);
  }
  if(mode==='air'){
    vy-=19*dt;y+=vy*dt;x+=vx*dt;
    if(y>floor/unit-3.77){y=floor/unit-3.77;vy=Math.min(0,vy);}
    if(Math.abs(x)>limit){x=clamp(x,-limit,limit);vx*=-.48;}
    if(y<=0){
      land=clamp(-vy*.032,0,.24);y=0;
      if(vy < -4){vy*=-.24;vx*=.63;}else state('idle');
    }
  }
  if(mode==='hold'&&grab&&performance.now()-grab.time>100)vx*=Math.exp(-10*dt);
  if(mode==='ball'||mode==='fish'){
    const ball=mode==='ball',r=ball?.264:.2;
    if(!heldToy&&now>=releaseAt){
      bvy-=14*dt;by+=bvy*dt;bx+=bvx*dt;
    }
    if(by<r){by=r;bvy=Math.abs(bvy)*(ball?.61:.16);bvx*=.88;}
    if(Math.abs(bx)>limit+.68){bvx*=-.8;bx=clamp(bx,-limit-.68,limit+.68);}
    const obj=toys[mode];obj.position.set(bx,by,1.13);
    if(!heldToy&&now>=releaseAt)obj.rotation.z-=bvx*dt*3;
    target=now<releaseAt?x:clamp(bx,-limit,limit);
    if(!heldToy&&Math.abs(bx-x)<.76&&by<.85){
      pawSide=bx>x?1:-1;
      if(ball&&catches<2){
        catches++;
        bvx=(x>0?-1:1)*4.2;
        bvy=7.1;by=.9;jump=now+.42;
        effect('✦');
      }
      else if(ball){state('paw',1.3);say('接住了！');effect('✦');}
      else{state('eat',1.85);say('好鲜呀！');}
    }
  }
  if(mode==='eat'){
    const k=(until-now)/1.85;
    toys.fish.rotation.z=sin(now*15)*.1;
    toys.fish.position.set(x,1.65+.05*sin(now*15),1.15);
    toys.fish.scale.setScalar(Math.sqrt(k));
  }else toys.fish.scale.setScalar(1);
  const localMove=Math.abs(target-x)>.04&&['walk','run','ball','fish'].includes(mode);
  const speed=mode==='walk'?1.04:3.2;
  const moving=localMove||!!stride;
  if(stride)walk+=dt*8;
  if(localMove){
    const dx=target-x,delta=clamp(dx,-speed*dt,speed*dt);
    x+=delta;walk+=Math.abs(delta)*6;
  }
  if(Math.abs(target-x)<=.04&&['walk','run'].includes(mode))state('idle');
  const nap=mode==='nap',hold=mode==='hold'||mode==='air',happy=mode==='pet'||mode==='eat';
  const follow=mouse&&now-mouse.time<3&&!nap&&!hold&&!moving;
  const lookX=follow?clamp((mouse.x-x)*.14,-.58,.58):moving?(stride||Math.sign(target-x))*.22:sin(now*.75)*.09;
  const lookY=heldToy?clamp((2.2-by)*.25,-.48,.35):follow?clamp((2.2-mouse.y)*.12,-.28,.32):moving?.23:0;
  if(mode==='spin'){
    const k=(now-until+2)/2;
    turn=2*Math.PI*(k*k*(3-2*k));
  }else turn=0;
  if(now>blink){blink=now+2+Math.random()*4;eyeClose=Math.max(now+.125,eyeClose);}
  const doze=nap||happy;
  for(const {pupil,lid} of cat.eyes){
    pupil.visible=!doze&&now>eyeClose;lid.visible=!pupil.visible;
    lid.scale.y=nap?-1:1;
  }
  cat.tongue.visible=happy;
  const pounce=mode==='ball'&&jump>now ? sin((jump-now)*Math.PI/.42) : 0;
  const bounce=(moving?Math.abs(sin(walk))*.112:0)+.38*pounce;
  const stretch=mode==='stretch'?sin(Math.PI*clamp((until-now)/1.9,0,1)):0;
  land*=Math.exp(-10*dt);
  lean=damp(lean,hold?clamp(vx*.065,-.4,.4):0,8,dt);
  cat.root.position.set(x,y+bounce,0);
  cat.root.rotation.z=lean;
  cat.root.rotation.y=damp(cat.root.rotation.y,stride?stride*.72:moving?clamp((target-x)*2,-1.1,1.1):0,9,dt);
  cat.root.scale.y=damp(cat.root.scale.y,nap?.84:1+stretch*.075,7,dt);
  cat.root.scale.x=1+land*.46;
  cat.body.position.y=damp(cat.body.position.y,nap?.61:1.08,10,dt);
  cat.head.position.y=1.12+sin(now*(nap?2.2:2.9))*.024-land;
  cat.head.rotation.y=damp(cat.head.rotation.y,lookX,7,dt);
  cat.head.rotation.x=damp(cat.head.rotation.x,nap?.32:happy?-.23+.08*sin(now*11):lookY-stretch*.27,9,dt);
  cat.head.rotation.z=damp(cat.head.rotation.z,nap?.21:happy?.18*sin(now*4):mode==='ear'?earSide*.24:sin(now*1.8)*.036,8,dt);
  const wag=mode==='tail'||happy?7:2.3;
  cat.tail.forEach((j,i)=>{
    j.rotation.z=i===0 ? -1.72 : i<8 ? .076 : .143+.045*sin(now*wag-i*.2);
    j.rotation.x=i===0?-.28:.025*sin(now*wag-i*.32);
  });
  for(let i=0;i<2;i++){
    const s=i?1:-1;
    cat.ears[i].rotation.z=-s*(.31+(nap?.55:0)+(mode==='ear'&&earSide===s?.36*sin(now*21):.045*sin(now*3+i)));
    const arm=cat.arms[i];
    arm.rotation.z=damp(arm.rotation.z,s*((mode==='paw'&&s===pawSide)||heldToy&&Math.abs(x-bx)<1&&s===(bx>x?1:-1)?2.45+.42*sin(now*14):stretch*1.67+pounce*1.63+(hold?.14:.27)),13,dt);
    arm.rotation.x=damp(arm.rotation.x,moving?s*.78*sin(walk):hold?-.25+lean:mode==='eat'?-1.62:-.32,10,dt);
    cat.legs[i].rotation.x=moving?-s*.86*sin(walk):hold?.33*sin(now*6+i):nap?-1.2:0;
  }
  cat.charm.rotation.z=.17*sin(now*4)+lean;
  const paired=directFrame(mode,now,now-started,x);
  shade.position.x=paired?cat.root.position.x:x;shade.material.opacity=.85/(1+y);
  toyShade.visible=mode==='ball'||mode==='fish';
  toyShade.position.set(bx,-.13,.8);toyShade.material.opacity=.7/(1+by);
  if(nap&&now>emitAt){effect('z');emitAt=now+1.35;}
  $('bubble').style.left=clamp(innerWidth/2+(x+.88)*unit,80,innerWidth-80)+'px';
  $('bubble').style.top=Math.max(50,floor-(y+3.7)*unit)+'px';
}
state('idle');
let last=performance.now();
function frame(t){
  if (!unit) {
    resize();
    if (!unit) { last=t; requestAnimationFrame(frame); return; }
  }
  if(reduced&&t-last<190){requestAnimationFrame(frame);return;}
  let dt=clamp((t-last)/1000,0,.25)*speed;last=t;
  while(dt>0){const slice=Math.min(dt,1/60);step(slice);dt-=slice;}
  if(reduced){cat.root.rotation.z=0;cat.head.rotation.z=0;}
  cat.root.rotation.y+=turn;
  keepModel();
  renderer.render(scene,camera);
  cat.root.rotation.y-=turn;
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
