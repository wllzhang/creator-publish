const supported = {
  douyin: ['ready', 'draft'],
  x: ['ready', 'draft'],
  youtube: ['ready', 'draft'],
};

export function assertSupportedMode(platform, mode, submit) {
  const modes = supported[platform] || ['ready', 'draft', 'submit'];
  if (!modes.includes(mode) || (submit && !modes.includes('submit'))) {
    throw new Error('unsupported --mode or submit on ' + platform + ' (want: ' + modes.join(' | ') + ')');
  }
}
