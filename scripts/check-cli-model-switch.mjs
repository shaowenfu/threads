// CI always exercises this flow with in-process members. Do not accept
// additional command-line options that could select a real CLI.
if (process.argv.length !== 2) throw Error('Use the offline model-switch check without arguments.')
process.argv.push('--with-progress', '--change-alias', '--minimax')
await import('./check-phase4-ui.mjs')
