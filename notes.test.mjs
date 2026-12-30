import test from 'node:test'
import assert from 'node:assert/strict'
import {editNote, setBrief, taskContext} from './notes.mjs'

const project = () => ({memory:'项目规则：新接口保留旧参数', version:3})
const pin = ({id,version}) => ({id,version})
const restart = value => JSON.parse(JSON.stringify(value))

test('v0.1 rules remain available without attaching project-wide notes', () => {
  const state = project()
  const empty = {goal:'',acceptance:'',notes:[],warnings:[]}
  assert.deepEqual(taskContext(state, {}), empty)
  editNote(state, {title:'接口',text:'私有参数'})
  assert.deepEqual(taskContext(state, {}), empty)
  assert.equal(state.memory, project().memory)
})

test('task briefs pin by ID, never title, and do not inherit other note data', () => {
  const s = project(), a = {}, b = {}
  const noteA = editNote(s, {title:'接口约定',text:'A 独享字段'})
  const noteB = editNote(s, {title:'接口约定',text:'B 独享字段'})
  const version = s.version
  const refs = [{...noteA, text:'篡改的正文'}]
  setBrief(s, a, {goal:'验证 A',acceptance:'保留旧参数',refs})
  setBrief(s, b, {goal:'验证 B',refs:[pin(noteB)]})
  refs[0].id = noteB.id
  assert.notEqual(noteA.id, noteB.id)
  assert.deepEqual(a.brief.refs, [pin(noteA)])
  assert.equal(a.briefVersion, 1)
  setBrief(s, a, restart(a.brief))
  assert.equal(a.briefVersion, 1)
  assert.equal(s.version, version)
  assert.deepEqual(taskContext(s, a), {
    goal:'验证 A',acceptance:'保留旧参数',notes:[noteA],warnings:[]
  })
  assert.deepEqual(taskContext(s, b).notes, [noteB])
  taskContext(s, a).notes[0].text = '不应写回'
  assert.equal(noteA.text,'A 独享字段')
  setBrief(s, a, {goal:'已取消授权'})
  assert.equal(a.briefVersion, 2)
  assert.deepEqual(taskContext(s, a).notes, [])
  assert.equal(s.version, version)
})

test('edits, stale versions, deletions and unknown references survive reload safely', () => {
  const s = project(), t = {}
  const a = editNote(s,{title:'接口 A',text:'第一版'})
  const b = editNote(s,{title:'接口 B',text:'删除前'})
  const first = {noteId:a.id, title:a.title, text:a.text, version:a.version}
  setBrief(s,t,{refs:[pin(a),pin(b),{id:'gone',version:1}]})
  editNote(s,first)
  assert.equal(s.version,3)
  editNote(s,{...first,title:'新标题',text:'新版私有值'})
  assert.throws(()=>editNote(s,first),/版本/)
  assert.throws(()=>editNote(s,{...first,remove:true}),/版本/)
  editNote(s,{noteId:b.id,version:1,remove:true})
  assert.equal(s.version,3)
  assert.doesNotMatch(JSON.stringify(s.notes),/删除前/)
  const ctx = taskContext(restart(s), restart(t))
  assert.deepEqual(ctx.notes,[])
  assert.equal(ctx.warnings.length,3)
  assert.match(ctx.warnings[0],/v1 版本冲突/)
  assert.match(ctx.warnings[1],/已删除/)
  assert.match(ctx.warnings[2],/不存在/)
  assert.doesNotMatch(JSON.stringify(ctx),/新标题|新版私有值|删除前/)
  setBrief(s,t,{refs:[pin(a)]})
  assert.equal(taskContext(s,t).notes[0].version,2)
})

test('preserve the brief and load whole notes in selected order within budget', () => {
  const s = project(), t = {}
  const large = editNote(s,{title:'超',text:'密'.repeat(6000)})
  const first = editNote(s,{title:'甲',text:'中'.repeat(5997)})
  const last = editNote(s,{title:'乙',text:'文'})
  const extra = editNote(s,{title:'丙',text:'余'})
  setBrief(s,t,{goal:'交付',acceptance:'检查签名',refs:[large, first, last, extra].map(pin)})
  const ctx = taskContext(s,t)
  assert.equal(ctx.goal, '交付')
  assert.equal(ctx.acceptance, '检查签名')
  assert.deepEqual(ctx.notes,[first,last])
  assert.equal(ctx.warnings.length,2)
  assert.ok(ctx.warnings.every(w=>w.includes('预算')))
  assert.doesNotMatch(JSON.stringify(ctx),/密|余/)
})

test('reject malformed edits without losing prior selections', () => {
  const s = project(), t = {}
  const a = editNote(s,{title:'有效笔记',text:'原始内容'})
  setBrief(s,t,{refs:[pin(a)]})
  const before = restart({s,t})
  assert.throws(()=>editNote(s,{title:'  ',text:'内容'}))
  assert.throws(()=>editNote(s,{noteId:'missing',version:1,remove:true}))
  assert.throws(()=>setBrief(s,t,{refs:[{id:a.id}]}))
  assert.throws(()=>setBrief(s,t,{refs:[pin(a),pin(a)]}))
  assert.throws(()=>setBrief(s,t,{refs:Array(21).fill(pin(a))}))
  assert.deepEqual({s,t}, before)
})
