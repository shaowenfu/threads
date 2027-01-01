export async function openDispatches(page) {
  const panel=page.locator('dialog[open] #brief-orders')
  if(!await page.locator('dialog.project-brief[open]').isVisible()) {
    await page.locator('#breadcrumb [data-action=edit]').waitFor()
    await page.locator('#brief-button').click()
  }
  await panel.waitFor()
  return panel
}

export async function closeDispatches(page) {
  const brief=page.getByRole('dialog',{name:'项目简报',exact:true})
  if(!await brief.isVisible()) return
  await brief.getByRole('button',{name:'关闭',exact:true}).click()
  await brief.waitFor({state:'hidden'})
}
