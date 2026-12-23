import {chromium} from '@playwright/test';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
const dir=resolve(process.argv[2]||'../../build/pet3d');
const browser=await chromium.launch({channel:'msedge',args:['--enable-unsafe-swiftshader']});
try{
  const page=await browser.newPage({viewport:{width:1080,height:800}});
  const errors=[];
  page.on('pageerror',e=>{console.log(e.message);errors.push(e.message)});
  page.on('console',m=>{if(m.type()==='error')console.log(m.text())});
  await page.goto(pathToFileURL(resolve(dir,'Orange-3D.html')).href);
  await page.waitForSelector('[data-mode="idle"]',{timeout:8000});
  const shot=async name=>{await page.waitForTimeout(450);await page.screenshot({path:resolve(dir,name+'.png')})};
  const mode=async name=>page.waitForSelector('[data-mode="'+name+'"]',{timeout:10000});
  await shot('orange');
  await page.mouse.click(431,235);await mode('ear');
  await page.mouse.click(540,320);await mode('pet');
  await page.mouse.move(540,473);await page.mouse.down();
  await page.mouse.move(705,290,{steps:4});await mode('hold');await shot('held');
  await page.mouse.up();await mode('idle');
  for(const [id,result] of [['turn','spin'],['nap','nap'],['nap','stretch'],['ball','paw'],['fish','eat']]){
    await page.click('#'+id);await mode(result);
  }
  await page.click('#reset');
  await page.click('#ball');
  await page.mouse.move(961,171);await page.mouse.down();
  await page.mouse.move(235,252,{steps:3});
  assert.equal(await page.locator('canvas').getAttribute('data-held'),'ball');
  await shot('play');
  await page.mouse.up();
  await mode('paw');
  await page.click('#reset');
  await page.mouse.dblclick(900,400);await mode('run');
  await page.click('#reset');
  await page.setViewportSize({width:390,height:800});await shot('mobile');
  assert.deepEqual(errors,[]);
  console.log('3D interactions passed');
} finally {await browser.close()}
