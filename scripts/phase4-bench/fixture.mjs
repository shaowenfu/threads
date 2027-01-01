export const CHANGES=Object.freeze({
  availability:['src/availability.mjs','test/availability.test.mjs'],
  scheduling:['src/scheduling.mjs','test/scheduling.test.mjs'],
})

export const specification=`# Appointment planner

The existing planDay(bounds, busy, requests) entry point calls two modules. Preserve its API.
Times are nonnegative safe integers measured in minutes. Windows are half-open, [start,end).

## Availability · src/availability.mjs

Export buildFreeWindows(bounds,busy). Bounds must have nonnegative safe-integer start and end with start < end, or throw RangeError. The busy argument must be an array, or throw TypeError. Skip malformed busy entries. Each needs safe-integer start and end with start < end. Busy times may be negative. Clip busy intervals to the bounds and subtract their union, including out-of-order, nested, overlapping and adjacent intervals. Return sorted, nonempty {start,end} windows using fresh objects. Do not mutate inputs.

## Scheduling · src/scheduling.mjs

Export scheduleRequests(free,requests). Free windows are already canonical, as produced by availability. Requests must be an array, or throw TypeError. Skip malformed entries. Valid entries have id matching /^[a-z][a-z0-9-]{0,31}$/, positive safe-integer duration, and integer priority in 0..9. Optional earliest and deadline must be nonnegative safe integers with earliest < deadline when both exist. Omitted earliest is 0. Omitted deadline has no extra bound. In duplicate IDs, keep the first valid entry even if it cannot fit.

Process valid unique requests by descending priority, preserving input order on ties. For each, choose the earliest start in a single available window at or after earliest, with end no later than that window and the optional deadline. Reserve that half-open interval while retaining both residual pieces, if present. A request that cannot fit must leave capacity untouched. Return {scheduled:[{id,start,end}],unscheduled:[id]}, with each array in processing order. Skip invalid entries entirely. Do not mutate inputs or rely on arithmetic outside the safe-integer range.

## Integration

planDay returns the original free windows plus the scheduling result. It is already wired up. Do not edit it, fixtures, package settings or dependencies. Add one focused Node test file per module you implement. Run the tests for your assigned module or modules. Report the actual command and result.
`

export const files={
  'README.md':specification,
  'package.json':JSON.stringify({name:'threads-benchmark-appointments',private:true,type:'module',scripts:{test:'node --test'}},null,2)+'\n',
  'src/availability.mjs':'export function buildFreeWindows() { return [] }\n',
  'src/scheduling.mjs':'export function scheduleRequests() { return {scheduled:[],unscheduled:[]} }\n',
  'src/plan.mjs':`import {buildFreeWindows} from './availability.mjs'
import {scheduleRequests} from './scheduling.mjs'

export function planDay(bounds,busy,requests) {
  const free=buildFreeWindows(bounds,busy)
  return {free,...scheduleRequests(free,requests)}
}
`,
  'test/smoke.test.mjs':`import test from 'node:test'
import assert from 'node:assert/strict'
import {planDay} from '../src/plan.mjs'

test('public entry point returns one plan',()=>{
  const plan=planDay({start:2,end:8},[],[])
  assert.deepEqual(Object.keys(plan).sort(),['free','scheduled','unscheduled'])
})
`,
}

// A deterministic offline worker exercises the same patch and replay path.
// These reference files are outside the synthetic project supplied to members.
export const simulatedChanges={
  'src/availability.mjs':`export function buildFreeWindows(bounds,busy) {
  const safe=Number.isSafeInteger
  if (!bounds || !safe(bounds.start) || !safe(bounds.end) || bounds.start<0 || bounds.start>=bounds.end) throw new RangeError('bounds')
  if (!Array.isArray(busy)) throw new TypeError('busy')
  const ranges=busy.filter(b=>b && safe(b.start) && safe(b.end) && b.start<b.end)
    .map(b=>({start:Math.max(b.start,bounds.start),end:Math.min(b.end,bounds.end)}))
    .filter(b=>b.start<b.end).sort((a,b)=>a.start-b.start)
  const free=[]
  let cursor=bounds.start
  for (const {start,end} of ranges) {
    if (start>cursor) free.push({start:cursor,end:start})
    cursor=Math.max(cursor,end)
  }
  if (cursor<bounds.end) free.push({start:cursor,end:bounds.end})
  return free
}
`,
  'src/scheduling.mjs':`export function scheduleRequests(free,requests) {
  if (!Array.isArray(requests)) throw new TypeError('requests')
  const safe=Number.isSafeInteger
  const seen=new Set(), queue=[]
  const windows=free.map(({start,end})=>({start,end}))
  for (const r of requests) {
    if (!r || typeof r.id!=='string' || !/^[a-z][a-z0-9-]{0,31}$/.test(r.id) ||
        !safe(r.duration) || r.duration<1 || !safe(r.priority) || r.priority<0 || r.priority>9 ||
        (r.earliest!==undefined && (!safe(r.earliest) || r.earliest<0)) ||
        (r.deadline!==undefined && (!safe(r.deadline) || r.deadline<0)) ||
        (r.earliest!==undefined && r.deadline!==undefined && r.earliest>=r.deadline) || seen.has(r.id)) continue
    seen.add(r.id)
    queue.push(r)
  }
  queue.sort((a,b)=>b.priority-a.priority)
  const scheduled=[],unscheduled=[]
  for (const r of queue) {
    const index=windows.findIndex(({start,end})=>r.duration<=Math.min(end,r.deadline??end)-Math.max(start,r.earliest??start))
    if (index<0) { unscheduled.push(r.id); continue }
    const window=windows[index]
    const start=Math.max(window.start,r.earliest??window.start),end=start+r.duration
    scheduled.push({id:r.id,start,end})
    windows.splice(index,1,...[
      {start:window.start,end:start},{start:end,end:window.end},
    ].filter(part=>part.start<part.end))
  }
  return {scheduled,unscheduled}
}
`,
  'test/availability.test.mjs':`import test from 'node:test'
import assert from 'node:assert/strict'
import {buildFreeWindows as free} from '../src/availability.mjs'

test('adjacent busy spans are combined',()=>{
  assert.deepEqual(free({start:0,end:9},[{start:3,end:5},{start:5,end:8}]),[{start:0,end:3},{start:8,end:9}])
})
`,
  'test/scheduling.test.mjs':`import test from 'node:test'
import assert from 'node:assert/strict'
import {scheduleRequests as schedule} from '../src/scheduling.mjs'

test('priority wins and leaves the other request unscheduled',()=>{
  assert.deepEqual(schedule([{start:0,end:3}],[{id:'later',duration:2,priority:0},{id:'first',duration:3,priority:4}]),
    {scheduled:[{id:'first',start:0,end:3}],unscheduled:['later']})
})
`,
}
