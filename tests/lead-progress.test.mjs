import assert from 'node:assert/strict'
import {test} from 'node:test'
import {workProgress} from '../apps/web/src/lead-progress.ts'

function task(key,status,options={}) {
  const {after=[],revision=1,...fields}=options
  const hasDelivery=!['suggested','queued','withdrawn','starting'].includes(status)
  const delivered=['review','accepted','returned'].includes(status)
  return {id:`${key}-${revision}`,key,turnId:`turn-${key}-${revision}`,revision,guideVersion:2,checkedGuide:2,
    status,stale:0,job:{title:'Private task title',after},messageId:hasDelivery?`delivery-${key}-${revision}`:null,
    delivery:delivered?'answered':hasDelivery?status:null,verdict:['accepted','returned'].includes(status)?status:null,...fields}
}

function stepMap(progress) {
  return Object.fromEntries(progress.steps.map(step=>[step.key,[step.stage,step.blockedBy]]))
}

test('only the latest revision of each key counts, including closed tasks',()=>{
  const rows=[task('retry','accepted'),task('retry','suggested',{revision:3}),task('retry','running',{revision:2}),
    task('receipt','accepted'),task('work','running'),task('queue','queued'),task('native','native-queued',{delivery:'queued'}),
    task('stale-withdrawal','stale',{delivery:'withdrawn',stale:1}),task('stopped','cancelled'),
    task('review','review'),task('returned','returned'),task('failed','failed'),task('unknown','unknown'),
    task('waiting','waiting')]
  for(const row of rows) {Object.freeze(row.job.after);Object.freeze(row.job);Object.freeze(row)}
  const progress=workProgress(Object.freeze(rows),2)
  const {steps,next,...counts}=progress
  assert.deepEqual(counts,{total:12,accepted:1,reported:0,active:3,attention:5,waiting:1,closed:2})
  assert.deepEqual(steps.find(step=>step.key==='retry'),{id:'retry-3',key:'retry',turnId:'turn-retry-3',
    status:'suggested',stage:'attention',after:[]})
  assert.equal(next.key,'unknown')
  assert.ok(!JSON.stringify(progress).includes('Private task title'))
})

test('a usable acceptance needs a current answered receipt and an explicit accepted verdict',()=>{
  const progress=workProgress([
    task('pending','review'),task('status-only','accepted',{verdict:null}),
    task('missing-receipt','accepted',{messageId:null}),task('no-delivery','accepted',{delivery:null}),
    task('stale','accepted',{stale:1}),task('old-guide','accepted',{guideVersion:1,checkedGuide:1}),
    task('rechecked','accepted',{guideVersion:1,checkedGuide:2}),task('basis-change','accepted',{basisChanged:true}),
    task('invalid-guide','accepted',{guideVersion:3,checkedGuide:2}),task('returned','returned'),
  ],2)
  assert.equal(progress.accepted,1)
  assert.equal(progress.attention,9)
  assert.equal(progress.steps.find(step=>step.stage==='accepted').key,'rechecked')
  assert.ok(progress.steps.some(step=>step.status==='accepted' && step.stage==='attention'))
  assert.deepEqual(workProgress([task('old-project','accepted',{guideVersion:0,checkedGuide:0})],0).accepted,1)
})

test('delivery waits for a prerequisite review and resumes only after valid acceptance',()=>{
  const downstream=task('downstream','queued',{after:['upstream']})
  const middle=task('middle','scheduled',{after:['downstream']})
  const done=task('previously-reviewed','accepted',{after:['upstream']})
  const row=task('upstream','review')
  const pending=workProgress([downstream,middle,done,row],2)
  assert.deepEqual(stepMap(pending),{
    downstream:['waiting','upstream'],middle:['waiting','upstream'],
    'previously-reviewed':['attention','upstream'],upstream:['attention',undefined],
  })
  assert.deepEqual(pending.next,{key:'upstream',action:'核对并验收交付'})
  const approved=workProgress([downstream,middle,done,task('upstream','accepted')],2)
  assert.deepEqual(stepMap(approved),{
    downstream:['active',undefined],middle:['waiting','downstream'],
    'previously-reviewed':['accepted',undefined],upstream:['accepted',undefined],
  })
})

test('replaced upstream evidence invalidates accepted and ready downstream work transitively',()=>{
  const rows=[task('leaf','queued',{after:['middle']}),task('middle','accepted',{after:['root']}),
    task('root','accepted',{basisChanged:true}),task('root','accepted',{revision:0})]
  const progress=workProgress(rows,2)
  assert.deepEqual(stepMap(progress),{leaf:['attention','root'],middle:['attention','root'],root:['attention',undefined]})
  assert.deepEqual(progress.next,{key:'root',action:'复核前置交付及本次结果'})
})

test('cycles, missing and closed prerequisites do not appear complete or ready',()=>{
  const cycle=workProgress([task('tail','accepted',{after:['b']}),task('a','accepted',{after:['b']}),
    task('b','accepted',{after:['a']}),task('self','accepted',{after:['self']})],2)
  assert.equal(cycle.attention,4)
  assert.equal(cycle.accepted,0)
  assert.ok(['a','b'].includes(cycle.next.key))
  assert.equal(cycle.next.action,'核对循环依赖')
  assert.equal(cycle.steps.find(step=>step.key==='self').blockedBy,'self')

  const unavailable=workProgress([task('leaf','queued',{after:['missing-link']}),
    task('missing-link','accepted',{after:['absent']}),task('after-closed','suggested',{after:['stopped']}),
    task('stopped','cancelled',{after:['after-closed']})],2)
  assert.deepEqual(stepMap(unavailable),{leaf:['attention','absent'],'missing-link':['attention','absent'],
    'after-closed':['attention','stopped'],stopped:['closed',undefined]})
  assert.deepEqual(unavailable.next,{key:'missing-link',action:'核对缺失的前置任务'})
})

test('an empty or completed board has no next step',()=>{
  assert.deepEqual(workProgress([],0),{total:0,accepted:0,reported:0,active:0,attention:0,waiting:0,closed:0,steps:[]})
  const progress=workProgress([task('done','accepted'),task('withdrawn','withdrawn')],2)
  assert.equal(progress.next,undefined)
})

test('an expired requirement does not hide a missing receipt',()=>{
  const old=task('order','stale',{stale:true,delivery:'unknown'})
  assert.deepEqual(workProgress([old],2).next,{key:'order',action:'核对原执行结果'})
  assert.equal(workProgress([{...old,delivery:'cancelled'}],2).closed,1)
})

test('a reported task needs no ordinary reminder and never counts as accepted',()=>{
  const row=task('text','review',{reported:true})
  const work=workProgress([row],2)
  assert.equal(work.reported,1)
  assert.equal(work.accepted,0)
  assert.equal(work.attention,0)
  assert.equal(work.next,undefined)
  assert.equal(workProgress([row,task('follow','queued',{after:['text']})],2).waiting,1)
  for(const change of [{messageId:null},{delivery:'unknown'},{delivery:'failed'},{stale:1},{basisChanged:true},{checkedGuide:1}]) {
    assert.equal(workProgress([{...row,...change}],2).attention,1)
  }
})
