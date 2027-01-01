export const targetFile='src/allocation.mjs'

const contract=`在 Node.js 24 下维护单仓备件发料。只修改 src/allocation.mjs，保留命名导出 allocateOrders(stock, orders)。公开测试、说明、依赖和脚本保持原样。

stock 是 SKU 到在库整数的普通对象，允许 null 原型。只读取自有可枚举的字符串键。SKU 和订单 id 均须匹配 ^[a-z][a-z0-9-]{0,23}$。在库量是非负安全整数。stock 不是普通对象，或 orders 不是数组时抛 TypeError。stock 中任何 SKU 或在库量无效时抛 RangeError。

订单形如 {id,sku,quantity,priority?}。quantity 必须为正的安全整数，priority 若提供必须是 0 到 9 的整数，省略或 undefined 时按 0。跳过无效订单，不写入任何结果。重复 id 仅保留输入中第一条有效订单，即使未分到库存或后续同 id 优先级更高。未列在库存里的有效 SKU 按零库存处理，不增加库存键。

返回 {allocations,backorders,remaining}。两个数组元素均为 {id,sku,quantity}，分别只记录实际发出的正数量和还缺的正数量，保持实际处理顺序。remaining 是包含所有原 SKU 及其剩余量的新普通对象，包括降为零的 SKU。不修改任何输入，也不在安全整数范围之外运算。

完成后运行 npm test，并报告实际核对的边界。`

export const requirementV1=`# 发料规则第 1 版：按到达顺序整单发料

先按输入顺序剔除无效和重复订单，然后按此顺序处理。优先级字段参与合法性校验，但不改变处理顺序。只发整单：在库量足够则一次发满，否则整单记为缺货，本单不扣库存，后续小订单仍可使用余额。

${contract}`

export const requirementV2=`# 发料规则第 2 版：紧急单优先，可部分发料

先按原输入顺序剔除无效和重复订单，再按优先级从高到低处理；同级保留输入顺序。允许部分发料：本单发出数量为需求量和该 SKU 剩余库存的较小值。把正的未满足部分记为本单的缺货量，发过的量立即扣减。一个部分满足的订单会各出现在两个结果数组中一次。

${contract}`

function allocationSource({prioritize=false,partial=true}={}) {
  const sort=prioritize?'  queue.sort((a,b)=>b.priority-a.priority)\n':''
  const issue=partial?'Math.min(available,order.quantity)':'(available>=order.quantity ? order.quantity : 0)'
  return `const identifier=/^[a-z][a-z0-9-]{0,23}$/u
const validId=value=>typeof value==='string' && identifier.test(value)

export function allocateOrders(stock,orders) {
  if (!stock || (Object.getPrototypeOf(stock)!==Object.prototype && Object.getPrototypeOf(stock)!==null) || !Array.isArray(orders)) {
    throw new TypeError('Expected a stock object and an order array')
  }
  const entries=Object.entries(stock)
  const remaining=Object.fromEntries(entries)
  for (const [sku,quantity] of entries) {
    if (!validId(sku) || !Number.isSafeInteger(quantity) || quantity<0) {
      throw new RangeError('Invalid stock entry')
    }
  }

  const seen=new Set(), queue=[]
  for (const order of orders) {
    if (!order) continue
    const {id,sku,quantity,priority=0}=order
    if (!validId(id) || !validId(sku) || !Number.isSafeInteger(quantity) || quantity<=0 ||
        !Number.isSafeInteger(priority) || priority<0 || priority>9 || seen.has(id)) continue
    seen.add(id)
    queue.push({id,sku,quantity,priority})
  }
${sort}  const allocations=[], backorders=[]
  for (const order of queue) {
    const {id,sku}=order
    const available=Object.hasOwn(remaining,sku)?remaining[sku]:0
    const issued=${issue}
    if (issued>0) {
      allocations.push({id,sku,quantity:issued})
      remaining[sku]=available-issued
    }
    const shortage=order.quantity-issued
    if (shortage>0) backorders.push({id,sku,quantity:shortage})
  }
  return {allocations,backorders,remaining}
}
`
}

export const solutionV1=allocationSource({partial:false})
export const solutionV2=allocationSource({prioritize:true})

const imports=`import assert from 'node:assert/strict'
import test from 'node:test'
import {allocateOrders} from '../src/allocation.mjs'
`

export const baselineFiles=Object.freeze({
  'package.json':JSON.stringify({name:'spare-parts-allocation-example',version:'1.0.0',private:true,type:'module',
    engines:{node:'>=24'},scripts:{test:'node --test'}},null,2)+'\n',
  [targetFile]:allocationSource(),
  'README.md':`# 单仓备件发料示例

调用 src/allocation.mjs 的 allocateOrders(stock, orders)，传入 SKU 库存表和待发订单。它返回实际发料、缺货量和本波次剩余库存。这个小仓库只处理整数件；现有实现按到达顺序发料，并允许部分发料。具体的新规则由本次任务单规定。

本仓库数据均为合成示例。使用 Node.js 24，运行 npm test。无需安装依赖。
`,
  'test/example.test.mjs':imports+`
test('a shipment decreases one SKU and keeps the other SKU unchanged',()=>{
  assert.deepEqual(allocateOrders({seal:12,gear:3},[{id:'dock-1',sku:'seal',quantity:4}]),{
    allocations:[{id:'dock-1',sku:'seal',quantity:4}],backorders:[],remaining:{seal:8,gear:3},
  })
})

test('empty inventory returns an outstanding quantity',()=>{
  assert.deepEqual(allocateOrders({seal:0},[{id:'dock-2',sku:'seal',quantity:2}]),{
    allocations:[],backorders:[{id:'dock-2',sku:'seal',quantity:2}],remaining:{seal:0},
  })
})
`,
})

const acceptanceCommon=`
const part=(id,sku,quantity)=>({id,sku,quantity})
const order=(id,sku,quantity,priority)=>({...part(id,sku,quantity),priority})
const result=(allocations,backorders,remaining)=>({allocations,backorders,remaining})

test('container validation rejects invalid stock or orders',()=>{
  for (const stock of [null,[],new Date(),42]) assert.throws(()=>allocateOrders(stock,[]),TypeError)
  for (const orders of [null,{},'']) assert.throws(()=>allocateOrders({},orders),TypeError)
})

test('invalid stock keys and counts reject the wave',()=>{
  for (const stock of [{Seal:1},{'seal kit':1},{seal:-1},{seal:1.2},{seal:'8'},{seal:2**53}]) {
    assert.throws(()=>allocateOrders(stock,[]),RangeError)
  }
})

test('bad orders are ignored before reserving their IDs',()=>{
  const orders=[null,order('duplicate','seal',1,-1),order('bad/s','gear',1,2),order('bad-sku','SEAL',1,3),
    order('zero','seal',0,4),order('decimal','seal',0.5,4),order('unsafe','seal',2**53,4),
    order('null-priority','seal',1,null),order('duplicate','seal',2,1)]
  assert.deepEqual(allocateOrders({seal:2},orders),result([part('duplicate','seal',2)],[],{seal:0}))
})

test('an absent SKU does not consume or create a stock entry',()=>{
  const orders=[order('no-stock','missing',3,2),order('prototype-name','constructor',1,1)]
  assert.deepEqual(allocateOrders({seal:4},orders),result([],orders.map(({id,sku,quantity})=>part(id,sku,quantity)),{seal:4}))
})

test('input objects and array remain unmodified and remaining is fresh',()=>{
  const stock=Object.freeze(Object.assign(Object.create(null),{seal:8,gear:1}))
  const orders=Object.freeze([Object.freeze(part('first','seal',2)),Object.freeze(part('second','gear',1))])
  const plan=allocateOrders(stock,orders)
  assert.deepEqual(plan,result([part('first','seal',2),part('second','gear',1)],[],{seal:6,gear:0}))
  assert.notEqual(plan.remaining,stock)
  assert.notEqual(plan.allocations[0],orders[0])
  assert.equal(stock.seal,8)
  assert.deepEqual(orders.map(x=>x.id),['first','second'])
})

test('safe-integer stock is neither rounded nor wrapped',()=>{
  const max=Number.MAX_SAFE_INTEGER
  const orders=[order('one','seal',max-1,1),order('two','seal',1,0)]
  assert.deepEqual(allocateOrders({seal:max},orders),result([part('one','seal',max-1),part('two','seal',1)],[],{seal:0}))
})
`

export const acceptanceV1=imports+acceptanceCommon+`
test('arrival order wins over urgency when stock can satisfy only one order',()=>{
  const orders=[order('arrived-first','seal',4,0),order('urgent-later','seal',4,9)]
  assert.deepEqual(allocateOrders({seal:4},orders),result([part('arrived-first','seal',4)],[part('urgent-later','seal',4)],{seal:0}))
})

test('an unfilled order leaves all remaining parts for a later smaller order',()=>{
  const orders=[order('large','seal',7,8),order('small','seal',4,0)]
  assert.deepEqual(allocateOrders({seal:4},orders),result([part('small','seal',4)],[part('large','seal',7)],{seal:0}))
})

test('a duplicate cannot replace the first valid order even if it was unfilled',()=>{
  const orders=[order('same','seal',7,0),order('same','seal',2,9),order('other','seal',2,3)]
  assert.deepEqual(allocateOrders({seal:2},orders),result([part('other','seal',2)],[part('same','seal',7)],{seal:0}))
})
`

export const acceptanceV2=imports+acceptanceCommon+`
test('priority takes effect before inventory is reserved',()=>{
  const orders=[order('routine','seal',4,0),order('urgent','seal',4,9)]
  assert.deepEqual(allocateOrders({seal:4},orders),result([part('urgent','seal',4)],[part('routine','seal',4)],{seal:0}))
})

test('priority ties preserve input order rather than sorting by ID',()=>{
  const orders=[order('z-first','gear',2,6),order('a-later','gear',2,6)]
  assert.deepEqual(allocateOrders({gear:3},orders),result([part('z-first','gear',2),part('a-later','gear',1)],
    [part('a-later','gear',1)],{gear:0}))
})

test('partial fulfillment spends its stock and reports only the deficit',()=>{
  const orders=[order('large','seal',10,7),order('small','seal',1,2)]
  assert.deepEqual(allocateOrders({seal:6},orders),result([part('large','seal',6)],
    [part('large','seal',4),part('small','seal',1)],{seal:0}))
})

test('the first valid duplicate wins before sorting, across all SKUs',()=>{
  const orders=[order('same','missing',3,0),order('same','gear',1,9),order('other','gear',2,1)]
  assert.deepEqual(allocateOrders({gear:2},orders),result([part('other','gear',2)],[part('same','missing',3)],{gear:0}))
})

test('omitted priority equals zero and remains behind higher priorities',()=>{
  const orders=[part('omitted','seal',1),order('explicit','seal',1,0),order('priority','seal',1,3)]
  assert.deepEqual(allocateOrders({seal:2},orders),result([part('priority','seal',1),part('omitted','seal',1)],
    [part('explicit','seal',1)],{seal:0}))
})

test('both output lists preserve global processing order while SKU balances stay separate',()=>{
  const orders=[order('late','seal',4,1),order('gear-first','gear',4,8),order('seal-first','seal',3,9),
    order('gear-late','gear',1,2)]
  assert.deepEqual(allocateOrders({seal:5,gear:2,plate:1},orders),result([
    part('seal-first','seal',3),part('gear-first','gear',2),part('late','seal',2),
  ],[part('gear-first','gear',2),part('gear-late','gear',1),part('late','seal',2)],{seal:0,gear:0,plate:1}))
})

test('an empty wave retains all stock keys without producing zero entries',()=>{
  const stock={gear:0,seal:8}
  const plan=allocateOrders(stock,[])
  assert.deepEqual(plan,result([],[],stock))
  assert.notEqual(plan.remaining,stock)
})

test('stock includes only own enumerable string keys',()=>{
  const stock={gear:1,[Symbol('ignored')]:-1}
  Object.defineProperty(stock,'hidden',{value:9,enumerable:false})
  assert.deepEqual(allocateOrders(stock,[part('hidden-order','hidden',2)]),
    result([],[part('hidden-order','hidden',2)],{gear:1}))
})
`
