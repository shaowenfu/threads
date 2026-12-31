import assert from 'node:assert/strict'
import {test} from 'node:test'
import {addUsage} from '../apps/web/src/run-usage.ts'

test('两侧都缺失时返回空对象', () => {
  assert.deepEqual(addUsage(undefined, undefined), {})
})

test('只有一侧时原样保留有效计数', () => {
  assert.deepEqual(addUsage(undefined, {model:'gpt-6.2-sol', input:10, output:0}),
    {model:'gpt-6.2-sol', input:10, output:0})
  assert.deepEqual(addUsage({cached:3}, undefined), {cached:3})
})

test('各字段独立求和', () => {
  const total = addUsage(
    {model:'old', input:1, output:2, cached:3, reasoning:4},
    {model:'new', input:10, output:20, cached:30, reasoning:40})
  assert.deepEqual(total, {model:'new', input:11, output:22, cached:33, reasoning:44})
  assert.deepEqual(Object.keys(total).sort(), ['cached','input','model','output','reasoning'])
})

test('0 是有意义的计数', () => {
  assert.deepEqual(addUsage({input:0}, {}), {input:0})
  assert.deepEqual(addUsage({input:0}, {input:0}), {input:0})
  assert.deepEqual(addUsage({input:5}, {input:0}), {input:5})
})

test('忽略负数、非安全整数和缺失计数', () => {
  assert.deepEqual(addUsage(
    {input:-1, output:1.5, cached:NaN, reasoning:Infinity},
    {input:2**53, output:-0.5, cached:'3', reasoning:null}), {})
  assert.deepEqual(addUsage({input:-1}, {input:-2}), {})
})

test('求和超出安全整数范围的字段被忽略', () => {
  assert.deepEqual(addUsage({input:Number.MAX_SAFE_INTEGER}, {input:1, output:2}), {output:2})
})

test('模型名保留最新的有效非空值', () => {
  assert.equal(addUsage({model:'old'}, {model:'new'}).model, 'new')
  assert.equal(addUsage({model:'old'}, {model:''}).model, 'old')
  assert.equal(addUsage({model:'old'}, {model:'   '}).model, 'old')
  assert.equal(addUsage({model:'old'}, {}).model, 'old')
  assert.equal(addUsage({model:'old'}, undefined).model, 'old')
  assert.equal(addUsage(undefined, {model:'solo'}).model, 'solo')
  assert.equal('model' in addUsage({model:''}, {model:'  '}), false)
})

test('结果不出现值为 undefined 的属性', () => {
  const total = addUsage({model:'', input:-1}, {output:0, cached:undefined, reasoning:NaN})
  assert.deepEqual(total, {output:0})
  assert.deepEqual(Object.keys(total), ['output'])
  for (const key of Object.keys(total)) assert.notEqual(total[key], undefined)
})

test('不修改传入对象', () => {
  const previous = Object.freeze({model:'old', input:1, output:-1})
  const current = Object.freeze({model:'new', input:2})
  const total = addUsage(previous, current)
  assert.deepEqual(previous, {model:'old', input:1, output:-1})
  assert.deepEqual(current, {model:'new', input:2})
  assert.notEqual(total, previous)
  assert.notEqual(total, current)
})

test('返回普通对象', () => {
  assert.equal(Object.getPrototypeOf(addUsage({input:1}, {input:2})), Object.prototype)
  assert.equal(Object.getPrototypeOf(addUsage(undefined, undefined)), Object.prototype)
})
