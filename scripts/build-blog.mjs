// Build only the two reviewed articles and their local media, never a user project.
import {copyFile, mkdir, readFile, writeFile} from 'node:fs/promises'
import {join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {marked} from 'marked'

const root = fileURLToPath(new URL('../', import.meta.url))
const repo = 'https://github.com/shaowenfu/threads'
const md = join(root, 'docs/blog')
function media(lang) {
  const basename = lang==='en' ? 'threads-demo-en' : 'threads-demo'
  return {poster:basename+'-cover.png', movie:basename+'.mp4'}
}
const pages = [
  {lang:'en', file:'README.md', page:'index.html', section:'Field notes',
    back:'Try Threads', play:'Watch the walkthrough', contribute:'Contribute',
    description:'Two Threads members look at why dark mode resets on reload and how to check theme changes across tabs.'},
  {lang:'zh-CN', file:'zh-CN.md', page:'zh-CN.html', section:'协作手记',
    back:'试用 Threads', play:'查看操作实录', contribute:'参与贡献',
    description:'深色模式刷新后重置了。两位 Threads 成员分别找原因、列用例，再考虑双标签页的主题同步。'},
]

async function render(current, other) {
  const {lang, file, section, back, play, description, contribute} = current
  const {poster,movie}=media(lang)
  const article = await readFile(join(md, file), 'utf8')
  const title = article.split('\n')[0].match(/^# ([^<>"]+)$/u)?.[1]
  const cover = '[!['
  const parts = article.split('\n\n')
  const sample = parts.findIndex(x=>x.startsWith(cover) && x.includes(poster) && x.includes(movie))
  if (!title || sample<2 || !parts[sample+1]?.startsWith('*')) throw Error('Missing article title or video in '+file)
  function html(blocks) {
    return marked.parse(blocks.join('\n\n'), {
      async:false,
      walkTokens(token) {
        if(token.type==='html' || token.type==='image') throw Error('Unexpected embedded content in '+file)
        if(token.type!=='link') return
        if(token.href===other.file) token.href=other.page
        else if(token.href.startsWith('../')) {
          const target = new URL(token.href, 'https://local.invalid/docs/blog/')
          if(target.hostname!=='local.invalid') throw Error('Invalid link')
          token.href=repo+'/blob/main'+target.pathname+target.hash
        } else if(token.href!==repo && !token.href.startsWith(repo+'/')) throw Error('Unexpected destination')
      },
    })
  }
  const guide=repo+'/blob/main/'+(lang==='en'?'README.md':'README.zh-CN.md')
  const contribution=repo+'/blob/main/'+(lang==='en'?'CONTRIBUTING.md':'docs/contributing.zh-CN.md')
  const switchLabel=other.lang==='en'?'English':'简体中文'
  return `<!doctype html>
<html lang="${lang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="${description}">
  <meta name="referrer" content="no-referrer">
  <meta name="color-scheme" content="light dark">
  <title>${title} · Threads</title>
  <link rel="alternate" hreflang="${other.lang}" href="${other.page}">
  <link rel="icon" href="icon.svg">
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <nav>
    <a class="brand" href="${repo}"><img src="icon.svg" width="32" height="32" alt="">Threads</a>
    <a lang="${other.lang}" hreflang="${other.lang}" href="${other.page}">${switchLabel}</a>
    <a class="action" href="${repo}">GitHub <span aria-hidden="true">↗</span></a>
  </nav>
  <main>
    <article>
      <header>
        <p class="section">${section} <span>/</span> <time datetime="2027-01-01">2027.01.01</time></p>
        ${html(parts.slice(0,sample))}
      </header>
      <figure>
        <video width="1440" height="900" controls playsinline preload="metadata" poster="${poster}" aria-label="${play}" aria-describedby="caption">
          <source src="${movie}" type="video/mp4">
          <a href="${movie}">${play}</a>
        </video>
        <figcaption id="caption">${html([parts[sample+1]])}</figcaption>
      </figure>
      ${html(parts.slice(sample+2))}
    </article>
  </main>
  <footer><a href="${guide}">${back}</a><a class="action" href="${contribution}">${contribute} <span aria-hidden="true">↗</span></a></footer>
</body>
</html>
`
}

if (process.argv.length!==3) throw Error('Use: node scripts/build-blog.mjs <new output directory>')
const output=resolve(process.argv[2])
const content=await Promise.all(pages.map((p,i)=>render(p,pages[1-i])))
await mkdir(output, {recursive:false})
for (const [i,{page}] of pages.entries()) await writeFile(join(output,page),content[i],{flag:'wx'})
for (const {lang} of pages) {
  for (const file of Object.values(media(lang))) await copyFile(join(root,'docs/media',file),join(output,file))
}
await copyFile(join(root,'apps/web/src/icon.svg'),join(output,'icon.svg'))
await copyFile(join(md,'style.css'),join(output,'style.css'))
console.log('Built English and Chinese articles with local video in',output)
