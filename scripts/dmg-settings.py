# Read by dmgbuild on both Mac architectures. Coordinates match the AppKit artwork.
format = 'UDZO'
filesystem = 'HFS+'
files = [defines['app']]
symlinks = {'Applications': '/Applications'}
icon = 'assets/icon.icns'
background = defines['background']
window_rect = ((180, 160), (660, 400))
default_view = 'icon-view'
icon_size = 108
text_size = 13
icon_locations = {
    'SpiceBridge512.app': (156, 189),
    'Applications': (504, 189),
}
