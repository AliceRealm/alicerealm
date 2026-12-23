import {group,oval} from './cat.js';

const social=new Set(['visit','chase','hug','share','collab','five']);
export function interpret(pose={},status='idle'){
  const gestures={typing:'work',read:'read',inspect:'read',think_chin:'think',scratch_head:'think',
    present:'ask',cheer:'done',wave:'paw',high_five:'paw',rest:'nap',shrug:'ask',carry:'read',knock:'paw'};
  if(status==='offline'&&pose.gesture==='rest')return 'idle';
  if(status==='waiting'||status==='blocked')return 'ask';
  return gestures[pose.gesture] || ({working:'work',waiting:'ask',blocked:'ask',completed:'done',thinking:'think',resting:'nap'})[status] || 'idle';
}

export function socialAction(event,beat){
  if(beat?.sharedProp==='gift'||event==='gift')return 'share';
  if(beat?.centerFx==='high_five_spark'||event==='high_five')return 'five';
  if(beat?.hostPose?.gesture==='typing'||beat?.hostPose?.prop==='headset')return 'collab';
  if(beat?.centerFx==='hearts'||event==='visit_accept')return 'hug';
  return 'visit';
}

export function direct(world,cat,scene){
  const guest=world.guest;
  const contact=group(scene);
  const shadow=oval(contact,'#755442',0,.02,0,1.04,.047,.59);
  shadow.material.transparent=true;
  shadow.material.opacity=.14;
  function socialPose(actor,side,t,action,k){
    const chase=action==='chase',hug=action==='hug',five=action==='five';
    const wave=Math.sin(t*8);
    const near=hug?1.03:five?1.24:1.62;
    const offset=side*(near+(1-k)*1.6);
    const travel=chase?Math.sin(t*2+side*.56):0;
    actor.root.position.set(offset+travel,chase?Math.abs(wave)*.22:five?.16*k:0,hug?side*.28:0);
    actor.root.rotation.y=chase?Math.cos(t*2+side*.56)*1.1:-side*(hug?.91:.43);
    actor.head.rotation.x=action==='collab'?.18:-.05;
    actor.head.rotation.z=side*(hug?.16:.06*wave);
    actor.head.rotation.y=0;
    for(let i=0;i<2;i++){
      const sign=i?1:-1;
      const reach=sign===-side;
      actor.arms[i].rotation.set(hug?-1.5:action==='collab'?-1+.32*wave*sign:chase?wave*sign*.81:-.38,0,
        sign*(reach&&five?1.85:reach&&action==='share'?1.22:action==='visit'&&reach?1.95+.3*wave:.23));
      actor.legs[i].rotation.x=chase?-wave*sign*.95:0;
      actor.eyes[i].pupil.visible=!hug;
      actor.eyes[i].lid.visible=hug;
    }
    actor.tail.forEach((bone,i)=>bone.rotation.z=side*(i===0?-1.72:i<8?.076:.14+.04*Math.sin(t*2-i*.21)));
  }
  return (mode,t,age,x)=>{
    const pair=social.has(mode),k=Math.min(1,age*1.8);
    guest.root.visible=pair;
    contact.visible=pair;
    world.gift.visible=mode==='share';
    world.work.visible=mode==='work'||mode==='collab';
    world.book.visible=mode==='read';
    world.work.position.x=pair?0:x;
    world.book.position.x=x;
    if(pair){
      socialPose(cat,-1,t,mode,k);
      socialPose(guest,1,t,mode,k);
      contact.position.x=guest.root.position.x;
      world.gift.position.set(Math.sin(age*2),1.14+.35*Math.abs(Math.cos(age*2)),1);
    }else if(mode==='work'||mode==='read'||mode==='think'){
      cat.head.rotation.x=.21+Math.sin(t*3)*.04;
      cat.arms.forEach((arm,i)=>{
        arm.rotation.x=mode==='work'?-1.1+.32*Math.sin(t*16+i*Math.PI):mode==='think'?-1.75:-1.3;
        arm.rotation.z=(i?1:-1)*-.33;
      });
    }else if(mode==='done'||mode==='ask'){
      cat.arms[1].rotation.z=2.43+.29*Math.sin(t*9);
      if(mode==='done'){
        cat.arms[0].rotation.z=-2.5;
        cat.root.position.y=.42*Math.abs(Math.sin(age*6));
      }
    }
    return pair;
  };
}
export const isPair=mode=>social.has(mode);
