import type { Frame } from '../../shared/ipc.ts'
import type { Layout } from './geometry.ts'

export type Filter = 'sharp' | 'smooth' | 'pixel'
const vertex = `#version 300 es
uniform vec4 bounds;
out vec2 uv;
void main(){
  uv = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  vec2 p = bounds.xy + uv*bounds.zw;
  gl_Position = vec4(p.x*2.-1.,1.-p.y*2.,0.,1.);
}`
const fragment = `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D screen;
uniform vec2 pixel;
uniform vec2 footprint;
uniform int filterMode;
out vec4 color;

vec3 tap(vec2 p) {return texture(screen,p).bgr;}
// Catmull–Rom reconstruction. The two central weights are nonnegative,
// so each pair can be combined into one hardware bilinear sample.
vec3 cubic(vec2 p) {
  vec2 index=p/pixel-.5;
  vec2 t=fract(index),base=floor(index)+.5;
  vec2 a=-.5*t*(1.-t)*(1.-t);
  vec2 b=1.+t*t*(1.5*t-2.5);
  vec2 c=t*(.5+t*(2.-1.5*t));
  vec2 d=-.5*t*t*(1.-t);
  vec2 mid=b+c;
  vec2 l=(base-1.)*pixel,m=(base+c/mid)*pixel,r=(base+2.)*pixel;
  vec3 top=a.x*tap(l)+mid.x*tap(vec2(m.x,l.y))+d.x*tap(vec2(r.x,l.y));
  vec3 row=a.x*tap(vec2(l.x,m.y))+mid.x*tap(m)+d.x*tap(vec2(r.x,m.y));
  vec3 bot=a.x*tap(vec2(l.x,r.y))+mid.x*tap(vec2(m.x,r.y))+d.x*tap(r);
  return a.y*top+mid.y*row+d.y*bot;
}
void main() {
  vec3 c=tap(uv);
  if(filterMode!=0 && max(footprint.x,footprint.y)>1.05) {
    // When reducing the image, integrate across the output pixel instead
    // of aliasing the guest's one-pixel rules and narrow glyph stems.
    vec2 d=.25*pixel*max(footprint-vec2(.55),vec2(0.));
    vec3 avg=.25*(tap(uv+d)+tap(uv-d)+tap(uv+vec2(-d.x,d.y))+tap(uv+vec2(d.x,-d.y)));
    c=mix(c,avg,clamp((max(footprint.x,footprint.y)-1.)*1.6,0.,1.));
  } else if(filterMode==2 && min(footprint.x,footprint.y)<.99) {
    // Limit the difference from linear interpolation on high contrast edges.
    c+=clamp(cubic(uv)-c,vec3(-.085),vec3(.085));
  }
  color=vec4(c,1.);
}`

export class Display {
  private gl: WebGL2RenderingContext
  private program: WebGLProgram
  private texture: WebGLTexture
  private uniforms: Record<string, WebGLUniformLocation | null> = {}
  private width = 0
  private height = 0
  readonly canvas: HTMLCanvasElement
  constructor(canvas: HTMLCanvasElement, gl: WebGL2RenderingContext) {
    this.canvas = canvas
    this.gl = gl
    const pr = (this.program = gl.createProgram()!)
    for (const [type, src] of [
      [gl.VERTEX_SHADER, vertex],
      [gl.FRAGMENT_SHADER, fragment],
    ] as const) {
      const shader = gl.createShader(type)!
      gl.shaderSource(shader, src)
      gl.compileShader(shader)
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
        throw Error(gl.getShaderInfoLog(shader) || 'GLSL')
      gl.attachShader(pr, shader)
      gl.deleteShader(shader)
    }
    gl.linkProgram(pr)
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(pr) || 'WebGL')
    gl.useProgram(pr)
    for (const name of ['bounds', 'pixel', 'footprint', 'filterMode'])
      this.uniforms[name] = gl.getUniformLocation(pr, name)
    this.texture = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, this.texture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.clearColor(0.015, 0.021, 0.029, 1)
  }

  update(frame: Frame) {
    const gl = this.gl
    const { width, height, x, y, w, h, data } = frame
    if (width !== this.width || height !== this.height) {
      this.width = width
      this.height = height
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    }
    gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, data)
  }

  draw(view: Layout, filter: Filter) {
    const { canvas, gl, uniforms } = this
    const cw = canvas.clientWidth,
      ch = canvas.clientHeight
    if (!this.width || !cw || !ch || gl.isContextLost()) return
    const w = Math.round(cw * devicePixelRatio),
      h = Math.round(ch * devicePixelRatio)
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
    }
    gl.viewport(0, 0, w, h)
    gl.clear(gl.COLOR_BUFFER_BIT)
    const kernel = filter === 'pixel' ? gl.NEAREST : gl.LINEAR
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, kernel)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, kernel)
    gl.uniform4f(uniforms.bounds, view.x / cw, view.y / ch, view.w / cw, view.h / ch)
    gl.uniform2f(uniforms.pixel, 1 / this.width, 1 / this.height)
    gl.uniform2f(
      uniforms.footprint,
      this.width / (view.w * devicePixelRatio),
      this.height / (view.h * devicePixelRatio),
    )
    gl.uniform1i(uniforms.filterMode, filter === 'pixel' ? 0 : filter === 'smooth' ? 1 : 2)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }
  destroy() {
    this.gl.deleteTexture(this.texture)
    this.gl.deleteProgram(this.program)
  }
}

// The SPICE surface is tightly packed, top-down BGRX. Its last byte is
// padding on some guests, not the opacity of the screenshot.
function paint(ctx: CanvasRenderingContext2D, { x, y, w, h, data }: Frame) {
  const block = ctx.createImageData(w, h)
  const dest = block.data
  for (let i = 0; i < dest.length; i += 4) {
    dest[i] = data[i + 2]
    dest[i + 1] = data[i + 1]
    dest[i + 2] = data[i]
    dest[i + 3] = 255
  }
  ctx.putImageData(block, x, y)
}

export function guestCanvas(frame: Frame) {
  const { width, height, x, y, w, h, data } = frame
  if (!width || !height || x || y || w !== width || h !== height || data.byteLength !== width * height * 4)
    throw Error('Получен неполный кадр виртуальной машины.')
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { alpha: false })
  if (!ctx) throw Error('Не удалось создать снимок экрана виртуальной машины.')
  paint(ctx, frame)
  return canvas
}

// On a virtualized Mac without Metal/WebGL2 keep the session accessible.
// Only the dirty rectangle is converted to RGBA on this path.
class SoftwareDisplay {
  private surface = document.createElement('canvas')
  private buffer = this.surface.getContext('2d', { alpha: false })!
  private canvas: HTMLCanvasElement
  private ctx: CanvasRenderingContext2D
  constructor(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D) {
    this.canvas = canvas
    this.ctx = ctx
  }
  update(frame: Frame) {
    const { width, height } = frame
    if (this.surface.width !== width || this.surface.height !== height) {
      this.surface.width = width
      this.surface.height = height
    }
    paint(this.buffer, frame)
  }
  draw(view: Layout, filter: Filter) {
    const c = this.canvas,
      ctx = this.ctx,
      r = devicePixelRatio
    if (!c.clientWidth || !c.clientHeight) return
    const width = Math.round(c.clientWidth * r),
      height = Math.round(c.clientHeight * r)
    if (c.width !== width || c.height !== height) {
      c.width = width
      c.height = height
    }
    ctx.fillStyle = '#040507'
    ctx.fillRect(0, 0, width, height)
    ctx.imageSmoothingEnabled = filter !== 'pixel'
    ctx.imageSmoothingQuality = filter === 'sharp' ? 'high' : 'low'
    ctx.drawImage(this.surface, view.x * r, view.y * r, view.w * r, view.h * r)
  }
  destroy() {
    this.surface.width = this.surface.height = 0
  }
}

export function createDisplay(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false })
  if (gl) return new Display(canvas, gl)
  const ctx = canvas.getContext('2d', { alpha: false })
  if (!ctx) throw Error('Не удалось создать графический контекст.')
  return new SoftwareDisplay(canvas, ctx)
}
