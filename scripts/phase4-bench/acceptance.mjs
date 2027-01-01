import assert from 'node:assert/strict'
import test from 'node:test'
import {buildFreeWindows as free} from './src/availability.mjs'
import {scheduleRequests as schedule} from './src/scheduling.mjs'
import {planDay} from './src/plan.mjs'

const scope='__BENCHMARK_SCOPE__'
const window=(start,end)=>({start,end})
const request=(id,duration,priority,options={})=>({id,duration,priority,...options})
const appointment=(id,start,end)=>({id,start,end})

if (scope==='availability' || scope==='both') {
  test('availability clips, sorts and merges the union of occupied intervals',()=>{
    assert.deepEqual(free(window(0,30),[
      window(21,25),window(8,13),window(11,16),window(-4,3),window(3,5),window(25,34),
      window(9,12),window(33,40),window(-10,-4),window(8,13),
    ]),[window(5,8),window(16,21)])
  })

  test('availability handles no work, whole coverage and touching bounds',()=>{
    const bounds=window(7,14)
    assert.deepEqual(free(bounds,[]),[bounds])
    assert.deepEqual(free(bounds,[window(0,7),window(14,18)]),[bounds])
    assert.deepEqual(free(bounds,[window(0,9),window(9,14)]),[])
  })

  test('availability filters invalid busy entries without mutating frozen inputs',()=>{
    const bounds=Object.freeze(window(0,9))
    const busy=Object.freeze([null,window(5,4),window(0.5,2),{start:3},window(NaN,8),Object.freeze(window(3,7))])
    const out=free(bounds,busy)
    assert.deepEqual(out,[window(0,3),window(7,9)])
    assert.notEqual(free(bounds,[])[0],bounds)
  })

  test('availability rejects unsupported bounds and nonarray occupied input',()=>{
    for (const input of [undefined,{},window(-2,5),window(4,4),window(0,Infinity),window(0,2**53)]) {
      assert.throws(()=>free(input,[]),RangeError)
    }
    assert.throws(()=>free(window(0,1),{}),TypeError)
    const end=Number.MAX_SAFE_INTEGER
    assert.deepEqual(free(window(end-7,end),[window(end-4,end-2)]),[window(end-7,end-4),window(end-2,end)])
  })

  test('availability matches a discrete occupancy oracle for 70 deterministic cases',()=>{
    for (let seed=0;seed<70;seed++) {
      const busy=Array.from({length:1+seed%8},(_,i)=>{
        const start=(seed*7+i*11)%29-5
        return window(start,start+(seed+i*3)%11+1)
      })
      const expected=[]
      for (let time=0;time<20;time++) {
        if (busy.some(({start,end})=>start<=time && time<end)) continue
        if (expected.at(-1)?.end===time) expected.at(-1).end++
        else expected.push(window(time,time+1))
      }
      assert.deepEqual(free(window(0,20),busy),expected,`seed ${seed}`)
    }
  })
}

if (scope==='scheduling' || scope==='both') {
  test('scheduling respects priority, stable ties and requested output order',()=>{
    assert.deepEqual(schedule([window(0,12)],[request('low',3,0),request('high',4,2),request('tie',2,2)]),{
      scheduled:[appointment('high',0,4),appointment('tie',4,6),appointment('low',6,9)],unscheduled:[],
    })
  })

  test('scheduling retains the prefix and suffix of an interior reservation',()=>{
    const windows=Object.freeze([Object.freeze(window(0,10))])
    const requests=Object.freeze([Object.freeze(request('middle',2,9,{earliest:4,deadline:6})),
      Object.freeze(request('left',4,8)),Object.freeze(request('right',4,7))])
    assert.deepEqual(schedule(windows,requests),{
      scheduled:[appointment('middle',4,6),appointment('left',0,4),appointment('right',6,10)],unscheduled:[],
    })
  })

  test('scheduling skips gaps and respects deadlines without consuming capacity on failure',()=>{
    const windows=[window(1,4),window(6,9)]
    assert.deepEqual(schedule(windows,[request('overlong',4,9),request('late',2,8,{earliest:4,deadline:7}),
      request('fits',3,7,{earliest:3}),request('early',3,6,{deadline:4})]),{
      scheduled:[appointment('fits',6,9),appointment('early',1,4)],unscheduled:['overlong','late'],
    })
  })

  test('scheduling keeps the first valid duplicate and ignores malformed requests',()=>{
    assert.deepEqual(schedule([window(0,6)],[null,request('UPPER',1,0),request('bad-priority',1,10),
      request('fraction',1.5,1),request('duplicate',0,0),request('duplicate',8,0),request('duplicate',1,9),
      request('invalid-range',1,3,{earliest:3,deadline:3}),request('not-a-number',1,3,{earliest:null}),
      request('final-spot',1,3,{deadline:1}),request('zero-deadline',1,0,{deadline:0})]),{
      scheduled:[appointment('final-spot',0,1)],unscheduled:['duplicate','zero-deadline'],
    })
    assert.throws(()=>schedule([],{}),TypeError)
  })

  test('scheduling uses safe arithmetic near the end of the numeric domain',()=>{
    const end=Number.MAX_SAFE_INTEGER
    assert.deepEqual(schedule([window(end-5,end)],[request('large',end,9),request('small',5,0)]),{
      scheduled:[appointment('small',end-5,end)],unscheduled:['large'],
    })
  })

  test('scheduling matches earliest-fit search on 50 deterministic discrete calendars',()=>{
    for (let seed=0;seed<50;seed++) {
      const windows=[window(0,5+seed%3),window(8+seed%2,18)]
      const requests=Array.from({length:7},(_,i)=>request(`r${i}`,1+(seed+i*5)%7,(seed+i*3)%5,
        {earliest:(3*seed+i*11)%13,deadline:14+(seed+i)%6}))
      const available=new Set(windows.flatMap(({start,end})=>Array.from({length:end-start},(_,i)=>start+i)))
      const expected={scheduled:[],unscheduled:[]}
      for (const {id,duration,priority:_,earliest,deadline} of [...requests].sort((a,b)=>b.priority-a.priority)) {
        let placed=false
        for (let start=earliest;start+duration<=deadline;start++) {
          const slots=Array.from({length:duration},(_,i)=>start+i)
          if (!slots.every(i=>available.has(i))) continue
          for (const slot of slots) available.delete(slot)
          expected.scheduled.push(appointment(id,start,start+duration))
          placed=true
          break
        }
        if (!placed) expected.unscheduled.push(id)
      }
      assert.deepEqual(schedule(windows,requests),expected,`seed ${seed}`)
    }
  })
}

if (scope==='both') {
  test('the public planner combines clipped free windows with prioritized appointments',()=>{
    assert.deepEqual(planDay(window(0,18),[window(3,6),window(8,9),window(15,21)],[
      request('highest',4,9),request('middle',3,8),request('short',2,7,{earliest:6,deadline:8}),request('missed',4,6),
    ]),{
      free:[window(0,3),window(6,8),window(9,15)],
      scheduled:[appointment('highest',9,13),appointment('middle',0,3),appointment('short',6,8)],unscheduled:['missed'],
    })
  })

  test('the public planner accepts a fully booked day and rejects invalid requests',()=>{
    assert.deepEqual(planDay(window(5,8),[window(0,14)],[request('missed',1,0)]),
      {free:[],scheduled:[],unscheduled:['missed']})
    assert.throws(()=>planDay(window(0,5),[],null),TypeError)
  })
}
