// Hosted Actions runners do not expose a reliable interactive desktop.
export const hasInteractiveWindowsDesktop =
  process.platform === 'win32' && process.arch === 'x64' &&
  process.env.RUNNER_ENVIRONMENT !== 'github-hosted'
