#!/usr/bin/env node
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {tmpdir} from 'node:os'
import {SourceChannelEdits, validateSourceChannelEdits} from '../utils/sourceChannelEdits.js'
import {buildChannelId} from '../utils/playlistConfig.js'
const dir=fs.mkdtempSync(tmpdir()+'/source-channel-edits-'),path=dir+'/edits.json',store=new SourceChannelEdits(path)
const a={id:'a',name:'源A',group:'默认',mode:'subscription',parsedChannels:[{name:'频道',group:'原组',url:'https://example.test/a.m3u8?quality=hd&token=one',logo:'https://example.test/a.png',opts:['http-referrer=https://example.test/'],catchup:'append',catchupDays:'3'},{name:'频道',group:'原组',url:'https://example.test/a.m3u8?quality=sd&token=one'},{name:'单台',group:'原组',url:'https://example.test/b.m3u8'}]}
const resolveGroup=c=>c.group||a.group
let passed=0
const check=(name,fn)=>{fn();passed++;console.log('✅ '+name)}
try{
 check('无修改不创建文件，原始频道内容和顺序保持',()=>{assert.equal(fs.existsSync(path),false);const rows=store.rows(a,{resolveGroup});assert.deepEqual(rows.map(r=>r.channel),a.parsedChannels);assert.equal(fs.existsSync(path),false)})
 const keys=store.rows(a).map(r=>r.key)
 check('同名多线路有独立键，改名/分组/隐藏不改上游缓存',()=>{const raw=structuredClone(a.parsedChannels);store.mutate(a,{action:'update',keys:[keys[0]],patch:{name:'本地台',group:'新组',hidden:true}},resolveGroup);const rows=store.rows(a,{resolveGroup});assert.equal(rows[0].channel.name,'本地台');assert.equal(rows[0].hidden,true);assert.equal(rows[1].channel.name,'频道');assert.deepEqual(a.parsedChannels,raw)})
 check('按稳定源ID隔离，相同频道另一来源不受影响',()=>{const b={...a,id:'b'};assert.equal(store.rows(b)[0].edited,false);a.name='重命名的源';assert.equal(store.rows(a)[0].hidden,true)})
 check('签名改变/源重排及重启仍保留修改',()=>{const changed=structuredClone(a);changed.parsedChannels.reverse();changed.parsedChannels[2].url=changed.parsedChannels[2].url.replace('one','two');const fresh=new SourceChannelEdits(path);const row=fresh.rows(changed).find(r=>r.channel.name==='本地台');assert.ok(row.hidden);assert.equal(row.key,keys[0]);assert.ok(row.channel.url.includes('token=two'))})
 check('地址未改时保留opts/回看，改址后不错误带给新地址',()=>{store.mutate(a,{action:'update',keys:[keys[0]],patch:{url:'https://other.test/new.m3u8'}},resolveGroup);const row=store.rows(a)[0];assert.equal(row.channel.opts,undefined);assert.equal(row.channel.catchup,undefined);assert.ok(a.parsedChannels[0].opts)})
 check('保存稳定播放列表身份；签名更新不影响旧配置档标识',()=>{const row=store.rows(a)[0],original=a.parsedChannels[0];assert.equal(row.playlistId,buildChannelId({groupName:original.group,channelName:original.name,tvgName:original.name,url:original.url}))})
 check('整条地址换掉时只为唯一同名组频道继承修改',()=>{store.mutate(a,{action:'update',keys:[keys[2]],patch:{name:'我的单台'}},resolveGroup);const changed=structuredClone(a);changed.parsedChannels[2].url='https://new.test/moved';assert.equal(store.rows(changed)[2].channel.name,'我的单台');changed.parsedChannels[0].url='https://new.test/unknown';assert.equal(store.rows(changed)[0].edited,false)})
 check('批量事务：过期键/非法值不会部分写入',()=>{const before=fs.readFileSync(path);assert.throws(()=>store.mutate(a,{action:'update',keys:[keys[1],'missing'],patch:{hidden:true}},resolveGroup));assert.deepEqual(fs.readFileSync(path),before);assert.throws(()=>store.mutate(a,{action:'update',keys:[keys[1]],patch:{url:'javascript:alert(1)'}},resolveGroup));assert.throws(()=>store.mutate(a,{action:'update',keys:[keys[1]],patch:{name:'bad\nline'}},resolveGroup));assert.deepEqual(fs.readFileSync(path),before)})
 check('明确频道分组可覆盖忽略源分组设置',()=>{const rows=store.rows(a,{resolveGroup:()=> '未分组'});assert.equal(rows[0].channel.group,'新组');assert.equal(rows[1].channel.group,'未分组')})
 check('恢复上游撤销该项，隐藏至零不重置其它源',()=>{store.mutate(a,{action:'reset',keys:[keys[0]]},resolveGroup);assert.equal(store.rows(a)[0].edited,false);assert.equal(store.rows(a)[0].channel.url,a.parsedChannels[0].url);assert.equal(store.rows(a)[2].edited,true)})
 check('完全重复的解析行可独立管理',()=>{const d={id:'duplicate',parsedChannels:[a.parsedChannels[0],a.parsedChannels[0]]};const rows=store.rows(d);assert.notEqual(rows[0].key,rows[1].key);store.mutate(d,{action:'update',keys:[rows[0].key],patch:{hidden:true}},resolveGroup);assert.equal(store.rows(d)[1].hidden,false)})
 check('坏文件及未知/污染字段拒绝，不降级覆盖',()=>{assert.throws(()=>validateSourceChannelEdits({version:1,sources:JSON.parse('{"__proto__":{}}')}));assert.throws(()=>store.mutate(a,{action:'update',keys:[keys[1]],patch:{opts:[]}},resolveGroup));fs.writeFileSync(path,'broken');assert.throws(()=>store.read());assert.throws(()=>store.mutate(a,{action:'reset',keys:[keys[1]]},resolveGroup));assert.equal(fs.readFileSync(path,'utf8'),'broken')})
 console.log(`全部通过 ${passed}/12`)
}finally{fs.rmSync(dir,{recursive:true,force:true})}
