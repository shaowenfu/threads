// Offline reading should work directly from the extracted artifact.
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {mkdtemp, readdir, readFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {promisify} from 'node:util'
import test from 'node:test'

const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE || 'playwright')

test('the two offline articles include local media and fit narrow screens',async t=>{
  const home=await mkdtemp(join(tmpdir(),'threads-article-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const out=join(home,'preview')
  const generate=()=>promisify(execFile)(process.execPath,[join(import.meta.dirname,'build-blog.mjs'),out])
  await generate()
  await assert.rejects(generate(),/EEXIST/u)
  assert.deepEqual((await readdir(out)).sort(),[
    'icon.svg','index.html','style.css','threads-demo-cover.png','threads-demo-en-cover.png','threads-demo-en.mp4','threads-demo.mp4','zh-CN.html',
  ])
  const mediaDirectory=join(import.meta.dirname,'..','docs','media')
  for(const suffix of ['.mp4','.gif','-cover.png']) {
    const en=await readFile(join(mediaDirectory,'threads-demo-en'+suffix))
    const zh=await readFile(join(mediaDirectory,'threads-demo'+suffix))
    assert.ok(en.length && zh.length && !en.equals(zh),'Expected distinct recordings for '+suffix)
  }
  const browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
  t.after(()=>browser.close())
  const page=await browser.newPage({offline:true})
  const requests=[]
  page.on('request',r=>{if(!r.url().startsWith('file:')) requests.push(r.url())})
  await page.goto(pathToFileURL(join(out,'index.html')).href)
  for(const lang of ['en','zh-CN']) {
    assert.equal(await page.locator('html').getAttribute('lang'),lang)
    const media=lang==='en'?'threads-demo-en':'threads-demo'
    const readme=await readFile(join(import.meta.dirname,'..',lang==='en'?'README.md':'README.zh-CN.md'),'utf8')
    assert.ok(readme.includes('](docs/media/'+media+'.gif)](docs/media/'+media+'.mp4)'))
    assert.ok(!readme.includes(lang==='en'?'docs/media/threads-demo.':'docs/media/threads-demo-en.'))
    assert.equal(await page.locator('video').getAttribute('poster'),media+'-cover.png')
    assert.equal(await page.locator('video source').getAttribute('src'),media+'.mp4')
    assert.equal(await page.locator('tbody tr').count(),3)
    assert.equal(await page.locator('script').count(),0)
    await page.waitForFunction(()=>{
      const v=document.querySelector('video')
      return !v.canPlayType('video/mp4; codecs="avc1.640028"') || v.readyState>=1 || !!v.error
    })
    const video=await page.locator('video').evaluate(async v=>{
      const img=new Image()
      img.src=v.poster
      await img.decode()
      return {poster:img.naturalWidth,duration:v.canPlayType('video/mp4; codecs="avc1.640028"')?v.duration:null}
    })
    assert.equal(video.poster,1440)
    if(video.duration!==null) assert.ok(video.duration>=25 && video.duration<=45)
    for(const colorScheme of ['light','dark']) {
      await page.emulateMedia({colorScheme})
      for(const width of [320,375,768,1366]) {
        await page.setViewportSize({width,height:800})
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
      }
    }
    await page.locator('nav [hreflang]').click()
  }
  assert.equal(await page.locator('html').getAttribute('lang'),'en')
  assert.deepEqual(requests,[])
})
