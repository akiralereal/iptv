#!/usr/bin/env node
import assert from 'node:assert/strict'
import { applyConfig, generateM3u8, generateTxt } from '../utils/playlistConfig.js'
import { protectAnnouncementConfig } from '../utils/announcement.js'
const source = ['migu', 'ext:ysp', 'ext:sc']
const channels = ['CCTV10科教', 'CCTV2财经', 'CCTV1综合'].flatMap((name, n) => source.map((id, i) => ({ id: `c${n}-${i}`, name, tvgId: name, tvgName: name, url: `https://example.test/${n}/${i}.m3u8`, sourceIds: [id] })))
const groups = [{name:'央视', channels}]
const priority = ['ext:sc', 'ext:ysp', 'migu']
const config = {groupSortMode:{央视:'name'},groupSourceOrder:{央视:priority}}
const sorted = cfg => applyConfig(groups, cfg)[0].channels
let passed=0
function check(name,fn){fn();passed++;console.log('✅ '+name)}
check('旧配置及手动模式输出不变',()=>{
 assert.deepEqual(sorted({}).map(c=>c.id),channels.map(c=>c.id))
 assert.deepEqual(sorted({groupSourceOrder:{央视:priority}}).map(c=>c.id),channels.map(c=>c.id))
})
check('名称按数字，三来源任意优先级在每个同名台生效',()=>{
 const result=sorted(config)
 assert.deepEqual(result.map(c=>c.name),['CCTV1综合','CCTV2财经','CCTV10科教'].flatMap(n=>[n,n,n]))
 for(let i=0;i<9;i+=3)assert.deepEqual(result.slice(i,i+3).map(c=>c.sourceIds[0]),priority)
 const reverse=sorted({...config,groupSourceOrder:{央视:priority.toReversed()}})
 for(let i=0;i<9;i+=3)assert.deepEqual(reverse.slice(i,i+3).map(c=>c.sourceIds[0]),priority.toReversed())
})
check('仅手动移动同一频道的一条来源，其他顺序不受自动规则覆盖',()=>{
 const order=channels.map(c=>`央视::${c.id}`).toReversed()
 assert.deepEqual(sorted({groupSourceOrder:{央视:priority},channelOrder:{央视:order}}).map(c=>`央视::${c.id}`),order)
})
check('未列出、缺少来源和同优先级稳定保留',()=>{
 const g=[{name:'组',channels:[{id:'a',name:'台',sourceIds:['unknown']},{id:'b',name:'台'},{id:'c',name:'台',sourceIds:['migu','ext:sc']}]}]
 const r=applyConfig(g,{groupSortMode:{组:'name'},groupSourceOrder:{组:priority}})[0].channels
 assert.deepEqual(r.map(c=>c.id),['c','a','b'])
})
check('源 URL/ID 刷新及新增同名频道仍按稳定来源标识排序',()=>{
 const changed=structuredClone(groups);changed[0].channels.forEach(c=>{c.id+='new';c.url+='?token=new'})
 changed[0].channels.push({id:'new',name:'CCTV2财经',sourceIds:['ext:sc']})
 const r=applyConfig(changed,config)[0].channels.filter(c=>c.name==='CCTV2财经')
 assert.deepEqual(r.map(c=>c.sourceIds[0]),['ext:sc','ext:sc','ext:ysp','migu'])
})
check('移动/改名后的显示组适用优先级，保留隐藏及禁源规则',()=>{
 const cfg={...config,groupRenameMap:{央视:'收藏'},groupSortMode:{收藏:'name'},groupSourceOrder:{收藏:priority},hiddenChannels:['央视::c2-0'],disabledSources:['ext:ysp']}
 const r=applyConfig(groups,cfg)[0]
 assert.equal(r.name,'收藏');assert.equal(r.channels.length,5)
 assert.ok(!r.channels.some(c=>c.sourceIds[0]==='ext:ysp'||c.id==='c2-0'))
 assert.deepEqual(r.channels.filter(c=>c.name==='CCTV2财经').map(c=>c.sourceIds[0]),['ext:sc','migu'])
})
check('M3U/TXT 的源1/源2顺序与后台一致，不只改变页面',()=>{
 const r=applyConfig(groups,config),m=generateM3u8(r),t=generateTxt(r)
 for(const text of [m,t])assert.ok(text.indexOf('/2/2.m3u8')<text.indexOf('/2/1.m3u8')&&text.indexOf('/2/1.m3u8')<text.indexOf('/2/0.m3u8'))
})
check('系统公告不能保存来源优先级，不改变输入对象',()=>{
 const c={groupSourceOrder:{公告:priority,央视:priority}};const result=protectAnnouncementConfig(c)
 assert.equal(result.groupSourceOrder.公告,undefined);assert.deepEqual(result.groupSourceOrder.央视,priority);assert.deepEqual(c.groupSourceOrder.公告,priority)
})
check('未知或损坏的来源顺序值不影响输出',()=>{
 assert.equal(sorted({...config,groupSourceOrder:{央视:'broken'}}).length,9)
 assert.equal(sorted({...config,groupSourceOrder:{央视:[null,{},'ext:sc']}})[0].sourceIds[0],'ext:sc')
})
console.log(`全部通过 ${passed}/9`)
