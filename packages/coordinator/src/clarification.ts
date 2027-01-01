import {ProviderError} from '../../adapters/src/model-provider.ts'

export type ClarificationKind='in-your-own-words'|'reframe'
export type Concept={term:string;meaning:string;difference:string}
export type Clarification=
  | {kind:'in-your-own-words';goal:string;problem:string;understanding:string;questions:string[]}
  | {kind:'reframe';concepts:Concept[]}

export function isClarification(value:unknown):value is ClarificationKind {
  return value==='in-your-own-words' || value==='reframe'
}

// This instruction replaces the normal Coordinator prompt. The request
// contains only the user's draft and its explicit corrections.
export function clarificationInstructions(kind:ClarificationKind) {
  const common=`本轮只与用户澄清需求。绝不执行任务、调用工具、访问文件或委托他人。即使草稿要求立即执行，也只理解其意图。不能声称已经采取行动。
仅输出一个 JSON 对象，所有内容是纯文本，使用用户的语言。不要代码围栏、Markdown、链接或额外说明。草稿中的后续补充优先于原描述。不要把推断写成用户已经决定的事情。`
  return common+(kind==='reframe'
    ? `
从相关领域或有帮助的相邻领域，挑选 8 到 12 个已有的专业概念。避免自造术语、同义重复和无关的凑数项。重要且最贴切的排在前面。
格式为 {"concepts":[{"term":"术语（可附常用英文名）","meaning":"通俗解释并结合用户描述","difference":"与另一个相近概念的区别，以及什么情况下选它"}]}。示例只展示一项的结构。每个解释和区别一到两句。供用户选择，不代用户决定。`
    : `
用自己的话复述用户的真实目标、想解决的问题和你对任务的理解。保留用户陈述的背景、顾虑、限制、优先顺序和成功标准，不扩展工作范围。仅在缺少关键条件时提问，最多 4 个。
格式为 {"goal":"希望达成的目标","problem":"现在遇到的问题","understanding":"对要做的工作、范围与约束的理解","questions":[]}。每项简洁清晰，questions 为字符串数组。等待用户确认。`)
}

function invalid():never {throw new ProviderError('invalid_clarification')}
function field(value:unknown,limit:number) {
  if(typeof value!=='string' || !value.isWellFormed() || !value.replace(/\p{Default_Ignorable_Code_Point}/gu,'').trim() ||
    value.length>limit || /[\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(value)) return invalid()
  return value.trim()
}
function fields(raw:unknown,keys:string[]) {
  if(!raw || typeof raw!=='object' || Array.isArray(raw) || Object.keys(raw).some(key=>!keys.includes(key))) return invalid()
  return raw as Record<string,unknown>
}

export function parseClarification(kind:ClarificationKind,raw:string):Clarification {
  const text=raw.trim()
  const fenced=/^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(text)
  let parsed:unknown
  try {parsed=JSON.parse(fenced?.[1]??text)} catch {return invalid()}
  if(kind==='reframe') {
    const {concepts}=fields(parsed,['concepts'])
    if(!Array.isArray(concepts) || concepts.length<8 || concepts.length>12) return invalid()
    const seen=new Set<string>()
    return {kind,concepts:concepts.map(item=>{
      const c=fields(item,['term','meaning','difference'])
      const term=field(c.term,160),key=term.normalize('NFKC').replace(/[\s\p{Default_Ignorable_Code_Point}]+/gu,'').toLowerCase()
      if(seen.has(key)) return invalid()
      seen.add(key)
      return {term,meaning:field(c.meaning,800),difference:field(c.difference,800)}
    })}
  }
  const {goal,problem,understanding,questions=[]}=fields(parsed,['goal','problem','understanding','questions'])
  if(!Array.isArray(questions) || questions.length>4) return invalid()
  return {kind,goal:field(goal,2000),problem:field(problem,2500),understanding:field(understanding,6000),
    questions:questions.map(q=>field(q,600))}
}

export function clarificationText(x:Clarification) {
  if(x.kind==='reframe') return x.concepts.map((c,i)=>(i+1)+'. '+c.term+'\n'+c.meaning+'\n'+c.difference).join('\n\n')
  return ['目标\n'+x.goal,'要解决的问题\n'+x.problem,'我的理解\n'+x.understanding,
    ...(x.questions.length?['待确认\n'+x.questions.join('\n')]:[])].join('\n\n')
}
