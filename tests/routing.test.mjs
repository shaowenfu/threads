import assert from 'node:assert/strict'
import {test} from 'node:test'
import {selectCodex} from '../apps/web/src/worker-routing.ts'

test('selectCodex returns default model and effort for an empty list', () => {
  for (const difficulty of ['simple', 'routine', 'complex']) {
    const result = selectCodex([], difficulty)
    assert.deepEqual(result, {model:'default', effort:'default'})
    assert.deepEqual(Object.keys(result), ['model', 'effort'])
  }
})

test('selectCodex matches luna, sol, and astra with low, medium, and high efforts', () => {
  const models = [
    {model:'gpt-6-luna', default:false, efforts:['low', 'medium']},
    {model:'gpt-6.2-sol', default:true, efforts:['low', 'medium', 'high']},
    {model:'gpt-6.3-astra', default:false, efforts:['medium', 'high']}
  ]
  assert.deepEqual(selectCodex(models, 'simple'), {model:'gpt-6-luna', effort:'low'})
  assert.deepEqual(selectCodex(models, 'routine'), {model:'gpt-6.2-sol', effort:'medium'})
  assert.deepEqual(selectCodex(models, 'complex'), {model:'gpt-6.3-astra', effort:'high'})
})

test('selectCodex picks the first matching model and matches names case-insensitively', () => {
  const models = [
    {model:'GPT-6-Luna-Mini', default:false, efforts:['medium']},
    {model:'gpt-6-luna-full', default:false, efforts:['low', 'medium']},
    {model:'Codex-Sol-First', default:false, efforts:['medium']},
    {model:'codex-sol-second', default:false, efforts:['medium']},
    {model:'ASTRA-Alpha', default:false, efforts:['high']},
    {model:'astra-beta', default:false, efforts:['high']}
  ]
  assert.deepEqual(selectCodex(models, 'simple'), {model:'GPT-6-Luna-Mini', effort:'default'})
  assert.deepEqual(selectCodex(models, 'routine'), {model:'Codex-Sol-First', effort:'medium'})
  assert.deepEqual(selectCodex(models, 'complex'), {model:'ASTRA-Alpha', effort:'high'})
})

test('selectCodex falls back to the list default model when the preferred tier is absent', () => {
  const models = [
    {model:'gpt-6-luna', default:false, efforts:['low']},
    {model:'codex-primary', default:true, efforts:['medium']},
    {model:'codex-backup', default:true, efforts:['high']}
  ]
  assert.deepEqual(selectCodex(models, 'routine'), {model:'codex-primary', effort:'medium'})
  assert.deepEqual(selectCodex(models, 'complex'), {model:'codex-primary', effort:'default'})
})

test('selectCodex falls back to default when neither preferred nor default model exists', () => {
  const models = [
    {model:'codex-custom', default:false, efforts:['low', 'medium', 'high']}
  ]
  assert.deepEqual(selectCodex(models, 'simple'), {model:'default', effort:'default'})
  assert.deepEqual(selectCodex(models, 'routine'), {model:'default', effort:'default'})
  assert.deepEqual(selectCodex(models, 'complex'), {model:'default', effort:'default'})
})

test('selectCodex falls back to default effort when selected model lacks the preferred effort', () => {
  const models = [
    {model:'gpt-6-luna', default:false, efforts:[]},
    {model:'gpt-6.2-sol', default:true, efforts:['low', 'high']},
    {model:'gpt-6.3-astra', default:false, efforts:['low', 'medium']}
  ]
  assert.deepEqual(selectCodex(models, 'simple'), {model:'gpt-6-luna', effort:'default'})
  assert.deepEqual(selectCodex(models, 'routine'), {model:'gpt-6.2-sol', effort:'default'})
  assert.deepEqual(selectCodex(models, 'complex'), {model:'gpt-6.3-astra', effort:'default'})
})

test('selectCodex is pure and returns only model and effort keys', () => {
  const models = Object.freeze([
    Object.freeze({model:'gpt-6.2-sol', default:true, efforts:Object.freeze(['medium'])})
  ])
  const result = selectCodex(models, 'routine')
  assert.deepEqual(result, {model:'gpt-6.2-sol', effort:'medium'})
  assert.deepEqual(Object.keys(result), ['model', 'effort'])
})
