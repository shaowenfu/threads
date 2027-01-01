// Use the same conversation and disclosures as a person using the workbench.
export async function openOptions(page) {
  const menu=page.locator('#conversation-options')
  await menu.waitFor()
  if(!await menu.evaluate(el=>el.open)) await menu.locator(':scope > summary').click()
  await menu.locator('.coordinator-options').waitFor()
  return menu
}

export async function openSettings(page) {
  const menu=await openOptions(page)
  await menu.locator('[data-action=lead-setup]').click()
  const form=page.locator('.lead-setup')
  await form.waitFor()
  return form
}

export async function reveal(locator) {
  await locator.waitFor({state:'attached'})
  // Click each disclosure from the outside in. Never unhide a disabled
  // permission or directly mutate application state from the test.
  for(let depth=0;depth<6;depth++){
    const outer=locator.locator('xpath=ancestor::details[not(@open)]').first()
    if(!await outer.count()) return locator
    await outer.locator(':scope > summary').click()
  }
  throw Error('Could not open conversation details')
}

export function showOrder(page,id) {
  return reveal(page.locator('#timeline .lead-task[data-order="'+id+'"]'))
}
