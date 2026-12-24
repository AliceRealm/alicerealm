import * as T from 'three';

// Only geometry is imported. OBJ material libraries, texture paths and scripts are never loaded.
export function parseParts(source){
  if(source.length>1500000)throw Error('OBJ 文件过大');
  const vertices=[], parts=new Map();
  let name='body',count=0;
  for(const line of source.split(/\r?\n/)){
    const [type,...args]=line.trim().split(/\s+/);
    if(type==='o'||type==='g')name=args[0];
    if(type==='v'){
      const point=args.slice(0,3).map(Number);
      if(point.length!==3||point.some(n=>!Number.isFinite(n)||Math.abs(n)>1e5))throw Error('顶点无效');
      vertices.push(point);
    }
    if(type!=='f')continue;
    if(!['body','head','armL','armR','legL','legR','earL','earR','eyes','trim'].includes(name))
      throw Error('请使用兼容的 OBJ 分组名称');
    if(args.length<3||args.length>64)throw Error('面片无效');
    const points=args.map(token=>{
      const n=Number(token.split('/')[0]);
      const p=vertices[n<0?vertices.length+n:n-1];
      if(!p)throw Error('顶点索引无效');
      return p;
    });
    if(!parts.has(name))parts.set(name,[]);
    const data=parts.get(name);
    for(let i=2;i<points.length;i++){
      if(++count>30000)throw Error('模型超过三万个三角面');
      data.push(...points[0],...points[i-1],...points[i]);
    }
  }
  if(!parts.has('body')||!parts.has('head'))throw Error('需要 body 和 head 分组');
  return parts;
}

export function modelPicker(cat,notice){
  const anchors={body:cat.body,head:cat.head,armL:cat.arms[0],armR:cat.arms[1],legL:cat.legs[0],legR:cat.legs[1],
    earL:cat.ears[0],earR:cat.ears[1],eyes:cat.head,trim:cat.body};
  const original=[],custom=[];
  cat.root.traverse(o=>{if(o.isMesh)original.push(o);});
  function clear(){
    for(const m of custom.splice(0)){m.removeFromParent();m.material.dispose();m.geometry.dispose();}
    for(const m of original)m.visible=m.userData.defaultVisible;
  }
  function load(text){
    const parts=parseParts(text);
    if(custom.length)clear();
    for(const m of original){m.userData.defaultVisible=m.visible;m.visible=false;}
    for(const [part,points] of parts){
      const geometry=new T.BufferGeometry();
      geometry.setAttribute('position',new T.Float32BufferAttribute(points,3));
      geometry.computeVertexNormals();
      const color=part==='eyes'?'#193048':part==='trim'?'#ff953b':part==='head'?'#d8f8fc':'#4fafa9';
      const mesh=new T.Mesh(geometry,new T.MeshStandardMaterial({color,side:T.DoubleSide}));
      anchors[part].add(mesh);
      custom.push(mesh);
    }
  }
  document.getElementById('obj').onchange=async e=>{
    try{
      const file=e.target.files[0];
      if(!file)return;
      if(file.size>1500000)throw Error('请选择 1.5 MB 内的模型');
      load(await file.text());
      notice('本次会话使用本地模型，不参与分享');
    }catch(err){notice(err.message);}
    finally{e.target.value='';}
  };
  document.getElementById('restore').onclick=()=>{if(custom.length)clear();notice('已恢复橘子猫');};
  return ()=>{
    if(custom.length)for(const m of original)m.visible=false;
  };
}
