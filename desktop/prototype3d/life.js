import {presets,validate} from './studio.js';
const $=id=>document.getElementById(id);
const bounded=n=>Math.max(0,Math.min(100,n));
export function life(world,perform) {
  const key='alice.pet3d.v1';
  let memory={design:presets[0],energy:83,mood:70,bond:5,personality:'curious',room:false};
  try {
    const saved=JSON.parse(localStorage.getItem(key));
    if(saved){
      memory.design=validate(saved.design);
      for(const k of ['energy','mood','bond'])if(Number.isFinite(saved[k]))memory[k]=bounded(saved[k]);
      if(['curious','quiet','active'].includes(saved.personality))memory.personality=saved.personality;
      memory.room=saved.room===true;
    }
  } catch {}
  const save=()=>{try{localStorage.setItem(key,JSON.stringify(memory));}catch{$('notice').textContent='本次修改仅在当前页面生效';}};
  function apply(d){
    memory.design=validate(d);
    world.apply(memory.design);
    for(const [k,v] of Object.entries(memory.design))$(k==='room'?'palette':k).value=v;
    save();
  }
  apply(memory.design);
  for(const key of ['hat','outfit','ears','palette','fur']){
    $(key).oninput=()=>apply({...memory.design,[key==='palette'?'room':key]:key==='ears'?+$(key).value:$(key).value});
  }
  function room() {
    world.room.visible=memory.room;
    $('room').setAttribute('aria-pressed',String(memory.room));
    $('room').textContent=memory.room?'出门':'小屋';
    window.dispatchEvent(new Event('resize'));
    save();
  }
  room();
  $('room').onclick=()=>{memory.room=!memory.room;room();perform('idle');};
  $('personality').value=memory.personality;
  $('personality').onchange=()=>{memory.personality=$('personality').value;save();};
  for(const [key,section] of Object.entries({closet:'wardrobe',social:'friends',jobs:'plans',more:'extras'})){
    $(key).onclick=()=>{
      for(const el of document.querySelectorAll('aside section'))el.hidden=el.id!==section;
      $('panel').hidden=false;
      $('confirm').hidden=true;
    };
  }
  $('close').onclick=()=>$('panel').hidden=true;
  document.addEventListener('keydown',e=>{if(e.key==='Escape')$('close').click();});
  for(const b of document.querySelectorAll('[data-act]'))b.onclick=()=>{perform(b.dataset.act);$('close').click();};
  for(const key of ['pet','ball','fish','nap','turn','reset']){
    const b=document.createElement('button');
    b.textContent=key==='nap'?'睡觉 / 醒来':$(key).textContent;
    b.onclick=()=>{$('close').click();$(key).click();};
    $('actions').append(b);
  }
  $('demo').onclick=()=>{perform('demo');$('close').click();};
  $('export').onclick=()=>{$('code').value=JSON.stringify(memory.design);$('code').select();};
  $('import').onclick=()=>{
    try{apply(JSON.parse($('code').value));$('notice').textContent='作品已穿戴';}
    catch{$('notice').textContent='分享码无效，已保留原装扮';}
  };
  function display(items=[]){
    $('market').replaceChildren();
    const show=(d,label)=>{
      const b=document.createElement('button');
      b.style.borderLeft='7px solid '+d.fur;
      b.textContent=label;
      b.onclick=()=>{apply(d);$('notice').textContent='已穿戴 · '+label;};
      $('market').append(b);
    };
    presets.forEach((d,i)=>show(d,['橘子','莓果','海盐'][i]));
    items.forEach((v,i)=>show(validate(v.design),v.mine?'我的作品':'社区作品 '+(i+1)));
  }
  display();
  $('notice').textContent='本地精选 · 可通过分享码交换作品';
  async function gallery(action){
    $('confirm').hidden=true;
    const buttons=document.querySelectorAll('#online button');
    buttons.forEach(b=>b.disabled=true);
    try{
      const items=await window.marketRequest(action,action==='publish'?memory.design:null);
      display(items);
      $('notice').textContent='社区作品 '+items.length+' 件 · 点击即可穿戴';
    }catch(e){$('notice').textContent=String(e).slice(0,80);}
    finally{buttons.forEach(b=>b.disabled=false);}
  }
  $('refresh').onclick=()=>gallery('list');
  $('publish').onclick=()=>$('confirm').hidden=false;
  $('cancel').onclick=()=>$('confirm').hidden=true;
  $('approve').onclick=()=>gallery('publish');
  $('withdraw').onclick=()=>gallery('withdraw');
  let tickAt=0,saveAt=0,lastBond=-5;
  function tick(now,mode){
    if(now<tickAt)return;
    tickAt=now+1;
    memory.energy=bounded(memory.energy+(mode==='nap'?1.5:['ball','run','chase'].includes(mode)?-.48:-.035));
    memory.mood=bounded(memory.mood+(mode==='idle'?-.04:.01));
    if(now>saveAt){saveAt=now+15;save();}
    const stats='心情 '+Math.round(memory.mood)+'  ·  精力 '+Math.round(memory.energy)+'  ·  亲密 '+Math.round(memory.bond);
    $('stats').textContent=$('details').textContent=stats;
  }
  function reward(now,mode){
    if(now-lastBond<1)return;
    lastBond=now;
    memory.bond=bounded(memory.bond+1);
    memory.mood=bounded(memory.mood+4);
    if(mode==='eat')memory.energy=bounded(memory.energy+18);
    save();
  }
  function choose(){
    if(memory.energy<18)return 'nap';
    if(memory.mood<32)return 'ball';
    const choices={active:['jump','run','ball','stretch'],quiet:['read','stretch','walk'],curious:['walk','stretch','jump','read']}[memory.personality];
    return choices[Math.floor(Math.random()*choices.length)];
  }
  function setRoom(visible){
    memory.room=Boolean(visible);
    room();
    perform('idle');
  }
  function setDesign(patch){
    if(!patch||typeof patch!=='object')return memory.design;
    const next={...memory.design};
    for(const k of ['fur','hat','outfit','room','ears']){
      if(patch[k]!==undefined)next[k]=k==='ears'?Number(patch[k]):patch[k];
    }
    try{apply(next);}catch{}
    if(['curious','active','quiet'].includes(patch.personality)){
      memory.personality=patch.personality;
      $('personality').value=patch.personality;
      save();
    }
    if(typeof patch.roomVisible==='boolean'&&patch.roomVisible!==memory.room){
      setRoom(patch.roomVisible);
    }
    return memory.design;
  }
  function openWardrobe(){
    $('closet').click();
  }
  window.addEventListener('pagehide',save);
  return {tick,reward,choose,memory,setRoom,setDesign,openWardrobe};
}
