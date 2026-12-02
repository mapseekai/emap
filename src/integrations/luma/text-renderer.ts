import {
  Buffer,
  type Device,
  type Texture,
  type RenderPass,
  type RenderPipeline,
  type Shader,
  type VertexArray,
  type Bindings,
  type ShaderLayout,
  type BufferLayout,
} from '@luma.gl/core';
import { cleanupGpu } from './gpu-cleanup';
import type { LabelFrame, PlacedLabel } from '../../engine/rendering/labels/manager';
import type { SdfGlyphQuad, SdfAtlasPage } from '../../engine/rendering/labels/text-types';
import { LabelCollisionGrid } from '../../engine/rendering/labels/geometry';

// MapLibre PBF has a 0.75 contour and an eight-texel distance range.
const SDF_CUTOFF = 0.75;
const EDGE_GAMMA = 0.84;

const vs = `#version 300 es
precision highp float;
layout(location=0) in vec2 corners;
layout(location=1) in vec4 pose;
layout(location=2) in vec2 extent;
layout(location=3) in vec4 atlasRect;
layout(location=4) in vec4 fillColor;
layout(location=5) in vec4 outlineColor;
layout(location=6) in vec2 parameters;
layout(std140) uniform textUniforms {vec4 viewport;vec2 framebufferSize;} text;
flat out vec4 glyphPose;
flat out vec4 glyphRect;
flat out vec2 glyphExtent;
flat out vec4 color;
flat out vec4 halo;
flat out vec2 effects;
void main(){
 vec2 offset=corners*extent*0.5;
 vec2 p=pose.xy+vec2(pose.z*offset.x-pose.w*offset.y,pose.w*offset.x+pose.z*offset.y);
 gl_Position=vec4(p/text.viewport.xy*vec2(2.,-2.)+vec2(-1.,1.),0.,1.);
 glyphPose=pose;glyphRect=atlasRect;glyphExtent=extent;color=fillColor;halo=outlineColor;effects=parameters;
}`;
const fs = `#version 300 es
precision highp float;
uniform sampler2D atlasTexture;
layout(std140) uniform textUniforms {vec4 viewport;vec2 framebufferSize;} text;
flat in vec4 glyphPose;
flat in vec4 glyphRect;
flat in vec2 glyphExtent;
flat in vec4 color;
flat in vec4 halo;
flat in vec2 effects;
out vec4 fragColor;
void main(){
 // Evaluate the SDF once at each device pixel center, including in an MSAA pass.
 vec2 center=(floor(gl_FragCoord.xy)+vec2(0.5))/text.framebufferSize;
 vec2 p=vec2(center.x,1.0-center.y)*text.viewport.xy-glyphPose.xy;
 vec2 local=vec2(dot(p,glyphPose.zw),dot(p,vec2(-glyphPose.w,glyphPose.z)))/dot(glyphPose.zw,glyphPose.zw);
 vec2 uv=mix(glyphRect.xy,glyphRect.zw,clamp(local/glyphExtent+vec2(0.5),0.,1.));
 float signedDistance=(texture(atlasTexture,uv).r-${SDF_CUTOFF})*effects.x*text.viewport.z;
 bool outline=text.viewport.w<0.5;
 float h=effects.y*text.viewport.z;
 float coverage=outline?min(smoothstep(-h-${EDGE_GAMMA},-h+${EDGE_GAMMA},signedDistance),1.-smoothstep(0.,${2 * EDGE_GAMMA},signedDistance)):smoothstep(-${EDGE_GAMMA},${EDGE_GAMMA},signedDistance);
 vec4 paint=outline?halo:color;
 if(outline&&effects.y<=0.)coverage=0.;
 float a=paint.a*coverage;if(a<=0.)discard;fragColor=vec4(paint.rgb*a,a);
}`;
const wgsl = `
struct Uniforms{viewport:vec4<f32>,framebufferSize:vec2<f32>};
@group(0) @binding(0) var<uniform> text:Uniforms;
@group(0) @binding(1) var atlasTexture:texture_2d<f32>;
@group(0) @binding(2) var atlasSampler:sampler;
struct Out{@builtin(position) position:vec4<f32>,@location(0) @interpolate(flat) glyphPose:vec4<f32>,@location(1) @interpolate(flat) glyphRect:vec4<f32>,@location(2) @interpolate(flat) glyphExtent:vec2<f32>,@location(3) @interpolate(flat) color:vec4<f32>,@location(4) @interpolate(flat) halo:vec4<f32>,@location(5) @interpolate(flat) effects:vec2<f32>};
@vertex fn vertexMain(@location(0) corners:vec2<f32>,@location(1) pose:vec4<f32>,@location(2) extent:vec2<f32>,@location(3) atlasRect:vec4<f32>,@location(4) fillColor:vec4<f32>,@location(5) outlineColor:vec4<f32>,@location(6) parameters:vec2<f32>)->Out{
 let offset=corners*extent*0.5;
 let p=pose.xy+vec2<f32>(pose.z*offset.x-pose.w*offset.y,pose.w*offset.x+pose.z*offset.y);
 return Out(vec4<f32>(p/text.viewport.xy*vec2<f32>(2.,-2.)+vec2<f32>(-1.,1.),0.,1.),pose,atlasRect,extent,fillColor,outlineColor,parameters);
}
@fragment fn fragmentMain(p:Out)->@location(0) vec4<f32>{
 let center=(floor(p.position.xy)+vec2<f32>(0.5))/text.framebufferSize;
 let offset=center*text.viewport.xy-p.glyphPose.xy;
 let local=vec2<f32>(dot(offset,p.glyphPose.zw),dot(offset,vec2<f32>(-p.glyphPose.w,p.glyphPose.z)))/dot(p.glyphPose.zw,p.glyphPose.zw);
 let uv=mix(p.glyphRect.xy,p.glyphRect.zw,clamp(local/p.glyphExtent+vec2<f32>(0.5),vec2<f32>(0.),vec2<f32>(1.)));
 let signedDistance=(textureSample(atlasTexture,atlasSampler,uv).r-${SDF_CUTOFF})*p.effects.x*text.viewport.z;
 let outline=text.viewport.w<0.5;
 let h=p.effects.y*text.viewport.z;
 var coverage=select(smoothstep(-${EDGE_GAMMA},${EDGE_GAMMA},signedDistance),min(smoothstep(-h-${EDGE_GAMMA},-h+${EDGE_GAMMA},signedDistance),1.-smoothstep(0.,${2 * EDGE_GAMMA},signedDistance)),outline);
 let paint=select(p.color,p.halo,outline);
 if(outline&&p.effects.y<=0.){coverage=0.;}
 let a=paint.a*coverage;if(a<=0.){discard;}return vec4<f32>(paint.rgb*a,a);
}`;
interface Instance {
  label: PlacedLabel;
  glyph: SdfGlyphQuad;
}
interface Page {
  texture: Texture;
  generation: number;
  version: number;
}
interface Batch {
  buffer: Buffer;
  poses: Buffer;
  vao: VertexArray;
  bindings: [Bindings, Bindings];
  count: number;
  bytes: number;
  hasHalo: boolean;
  hasFill: boolean;
  instances: readonly Instance[];
}

const ATLAS_PAGE_LIMIT = 4;
const GLYPH_FLOATS = 16;
const POSE_FLOATS = 4;

const initialTextStats = {
  mode: 'sdf',
  drawCalls: 0,
  bufferUploads: 0,
  bufferUploadedBytes: 0,
  bufferAllocations: 0,
  reusedBatches: 0,
  stagingBytes: 0,
  textureUploads: 0,
  textureUploadedBytes: 0,
  liveTextureBytes: 0,
  liveBufferBytes: 0,
  glyphInstances: 0,
};
export const EMPTY_TEXT_STATS = Object.freeze(initialTextStats);

export class GpuTextRenderer {
  private shaders: Shader[] = [];
  private pipeline!: RenderPipeline;
  private quad!: Buffer;
  private uniforms: Buffer[] = [];
  private pages = new Map<SdfAtlasPage, Page>();
  private groups: Batch[][] = [];
  private staging = new Float32Array(0);
  private poses = new Float32Array(0);
  private key: string | undefined;
  private generations = new Map<SdfAtlasPage, number>();
  private usedPages = new Set<SdfAtlasPage>();
  private size = '';
  private disposed = false;
  private layout!: ShaderLayout;
  private buffers!: BufferLayout[];
  readonly stats = { ...EMPTY_TEXT_STATS };
  get memoryStats() {
    return {
      bufferBytes: this.disposed
        ? 0
        : this.stats.liveBufferBytes +
          (this.quad?.byteLength ?? 0) +
          this.uniforms.reduce((n, b) => n + b.byteLength, 0),
      textureBytes: this.stats.liveTextureBytes,
    };
  }
  constructor(
    private readonly device: Device,
    private readonly backend: 'webgl' | 'webgpu',
  ) {
    const webgpu = backend === 'webgpu';
    try {
      const vertex = device.createShader({
        stage: 'vertex',
        language: webgpu ? 'wgsl' : 'glsl',
        source: webgpu ? wgsl : vs,
      });
      this.shaders.push(vertex);
      const fragment = webgpu
        ? vertex
        : device.createShader({ stage: 'fragment', language: 'glsl', source: fs });
      if (fragment !== vertex) this.shaders.push(fragment);
      const attributes = [
        ['corners', 2],
        ['pose', 4],
        ['extent', 2],
        ['atlasRect', 4],
        ['fillColor', 4],
        ['outlineColor', 4],
        ['parameters', 2],
      ] as const;
      this.layout = {
        attributes: attributes.map(([name, n], location) => ({
          name,
          location,
          type: `vec${n}<f32>` as 'vec2<f32>' | 'vec4<f32>',
          stepMode: location ? 'instance' : 'vertex',
        })),
        bindings: [
          { name: 'textUniforms', type: 'uniform', group: 0, location: 0, minBindingSize: 32 },
          { name: 'atlasTexture', type: 'texture', group: 0, location: 1 },
          ...(webgpu
            ? [{ name: 'atlasSampler', type: 'sampler' as const, group: 0, location: 2 }]
            : []),
        ],
      };
      let offset = 0;
      this.buffers = [
        { name: 'corners', format: 'float32x2', stepMode: 'vertex' },
        {
          name: 'poses',
          byteStride: POSE_FLOATS * Float32Array.BYTES_PER_ELEMENT,
          stepMode: 'instance',
          attributes: [{ attribute: 'pose', format: 'float32x4', byteOffset: 0 }],
        },
        {
          name: 'glyphs',
          byteStride: GLYPH_FLOATS * Float32Array.BYTES_PER_ELEMENT,
          stepMode: 'instance',
          attributes: attributes.slice(2).map(([attribute, n]) => {
            const byteOffset = offset;
            offset += n * 4;
            return { attribute, format: `float32x${n}` as 'float32x2' | 'float32x4', byteOffset };
          }),
        },
      ];
      this.pipeline = device.createRenderPipeline({
        id: 'emap-sdf-glyphs',
        vs: vertex,
        fs: fragment,
        shaderLayout: this.layout,
        bufferLayout: this.buffers,
        vertexEntryPoint: 'vertexMain',
        fragmentEntryPoint: 'fragmentMain',
        topology: 'triangle-list',
        depthStencilAttachmentFormat: webgpu ? 'depth24plus' : undefined,
        parameters: {
          cullMode: 'none',
          depthCompare: 'always',
          depthWriteEnabled: false,
          blend: true,
          blendColorOperation: 'add',
          blendAlphaOperation: 'add',
          blendColorSrcFactor: 'one',
          blendColorDstFactor: 'one-minus-src-alpha',
          blendAlphaSrcFactor: 'one',
          blendAlphaDstFactor: 'one-minus-src-alpha',
          ...(webgpu ? { sampleCount: 4 } : {}),
        },
      });
      this.quad = device.createBuffer({
        data: new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
        usage: Buffer.VERTEX,
      });
      for (let i = 0; i < 2; i++)
        this.uniforms.push(
          device.createBuffer({ byteLength: 32, usage: Buffer.UNIFORM | Buffer.COPY_DST }),
        );
    } catch (e) {
      this.dispose();
      throw e;
    }
  }
  private page(source: SdfAtlasPage): Page {
    let entry = this.pages.get(source);
    if (!entry) {
      entry = {
        texture: this.device.createTexture({
          id: 'emap-sdf-atlas',
          width: source.width,
          height: source.height,
          format: 'r8unorm',
          sampler: {
            minFilter: 'linear',
            magFilter: 'linear',
            addressModeU: 'clamp-to-edge',
            addressModeV: 'clamp-to-edge',
          },
        }),
        generation: -1,
        version: -1,
      };
      this.pages.set(source, entry);
      this.stats.liveTextureBytes += source.width * source.height;
    }
    return entry;
  }
  private uploadPage(source: SdfAtlasPage, entry: Page): void {
    if (entry.generation !== source.generation || entry.version !== source.version) {
      const updates = source.updates;
      let x = 0,
        y = 0,
        width = source.width,
        height = source.height;
      if (
        entry.generation === source.generation &&
        entry.version >= 0 &&
        updates?.length &&
        entry.version >= updates[0].version - 1 &&
        updates[updates.length - 1].version === source.version
      ) {
        let right = 0,
          bottom = 0;
        x = source.width;
        y = source.height;
        for (const update of updates)
          if (update.version > entry.version) {
            const [left, top, w, h] = update.rect;
            x = Math.min(x, left);
            y = Math.min(y, top);
            right = Math.max(right, left + w);
            bottom = Math.max(bottom, top + h);
          }
        width = right - x;
        height = bottom - y;
      }
      // WebGL uses unpack alignment 1 and WebGPU uses queue.writeTexture.
      entry.texture.writeData(source.data, {
        x,
        y,
        width,
        height,
        byteOffset: y * source.width + x,
        bytesPerRow: source.width,
      });
      entry.generation = source.generation;
      entry.version = source.version;
      this.stats.textureUploads++;
      this.stats.textureUploadedBytes += width * height;
    }
  }
  draw(
    pass: RenderPass,
    frame: LabelFrame,
    width: number,
    height: number,
    dpr: number,
    framebuffer: { readonly width: number; readonly height: number },
  ): void {
    if (this.disposed) return;
    let changed = frame.key !== this.key;
    for (const [page, generation] of this.generations)
      if (page.generation !== generation) changed = true;
    if (changed) {
      this.generations.clear();
      for (const label of frame.labels)
        for (const glyph of label.raster.glyphs)
          this.generations.set(glyph.page, glyph.page.generation);
      const reusable = this.groups.flat();
      let consumed = 0;
      this.groups = [];
      this.stats.glyphInstances = 0;
      try {
        const labels = frame.labels.filter((label) =>
          label.raster.glyphs.every((glyph) => glyph.generation === glyph.page.generation),
        );
        const used = this.usedPages;
        used.clear();
        for (const label of labels) for (const glyph of label.raster.glyphs) used.add(glyph.page);
        let missing = 0;
        for (const source of used) {
          if (!this.pages.has(source)) missing++;
        }
        // Keep resident pages across navigation even when some glyphs leave the viewport.
        for (const [source, page] of this.pages) {
          if (this.pages.size + missing <= ATLAS_PAGE_LIMIT) break;
          if (used.has(source)) continue;
          this.pages.delete(source);
          this.stats.liveTextureBytes -= source.width * source.height;
          page.texture.destroy();
        }
        let grid = new LabelCollisionGrid();
        let group: PlacedLabel[] = [];
        const groups: PlacedLabel[][] = [];
        for (const label of labels) {
          if (grid.collides(label.bounds)) {
            groups.push(group);
            group = [];
            grid = new LabelCollisionGrid();
          }
          group.push(label);
          grid.insert(label.bounds);
        }
        if (group.length) groups.push(group);
        for (const labels of groups) {
          const runs = new Map<SdfAtlasPage, Instance[]>();
          for (const label of labels)
            for (const glyph of label.raster.glyphs) {
              let run = runs.get(glyph.page);
              if (!run) runs.set(glyph.page, (run = []));
              run.push({ label, glyph });
            }
          const batches: Batch[] = [];
          this.groups.push(batches);
          for (const run of runs.values()) {
            const old = reusable[consumed];
            const batch = this.batch(run, old);
            consumed++;
            batches.push(batch);
            if (old && old !== batch) this.releaseBatches([old]);
          }
        }
        this.key = frame.key;
      } catch (error) {
        this.key = undefined;
        this.clearBatches();
        throw error;
      } finally {
        this.releaseBatches(reusable.slice(consumed));
      }
    }
    if (!this.groups.length) return;
    for (const [source, page] of this.pages) {
      if (this.usedPages.has(source)) this.uploadPage(source, page);
    }
    const size = `${width}:${height}:${dpr}:${framebuffer.width}:${framebuffer.height}`;
    if (size !== this.size) {
      for (let i = 0; i < 2; i++)
        this.uniforms[i].write(
          new Float32Array([width, height, dpr, i, framebuffer.width, framebuffer.height, 0, 0]),
        );
      this.size = size;
    }
    pass.setPipeline(this.pipeline);
    for (const group of this.groups) {
      for (const stage of [0, 1] as const)
        for (const batch of group) {
          if (stage === 0 ? !batch.hasHalo : !batch.hasFill) continue;
          pass.setBindings(batch.bindings[stage], {
            _bindGroupCacheKeys: { 0: batch.bindings[stage] },
          });
          pass.setVertexArray(batch.vao);
          if (pass.draw({ vertexCount: 6, instanceCount: batch.count, isInstanced: true }))
            this.stats.drawCalls++;
        }
    }
  }
  private batch(instances: readonly Instance[], previous?: Batch): Batch {
    const source = instances[0].glyph.page,
      page = this.page(source);
    const bytes = instances.length * (GLYPH_FLOATS + POSE_FLOATS) * Float32Array.BYTES_PER_ELEMENT;
    const reuse = previous && previous.bytes >= bytes ? previous : undefined;
    const sameStatic =
      reuse?.instances.length === instances.length &&
      instances.every(
        (instance, i) =>
          instance.glyph === reuse.instances[i].glyph &&
          instance.label.raster === reuse.instances[i].label.raster &&
          (instance.label.scale ?? 1) === (reuse.instances[i].label.scale ?? 1),
      );
    const length = instances.length * GLYPH_FLOATS;
    const poseLength = instances.length * POSE_FLOATS;
    if (!sameStatic && this.staging.length < length) this.staging = new Float32Array(length);
    if (this.poses.length < poseLength) this.poses = new Float32Array(poseLength);
    this.stats.stagingBytes = this.staging.byteLength + this.poses.byteLength;
    const data = this.staging.subarray(0, length),
      poses = this.poses.subarray(0, poseLength);
    const hasHalo = instances.some(
      ({ label }) => label.raster.haloWidth > 0 && label.raster.haloColor[3] > 0,
    );
    const hasFill = instances.some(({ label }) => label.raster.color[3] > 0);
    let last: PlacedLabel | undefined,
      c = 1,
      sine = 0;
    for (let i = 0; i < instances.length; i++) {
      const { label: l, glyph: g } = instances[i];
      if (l !== last) {
        c = Math.cos(l.angle);
        sine = Math.sin(l.angle);
        last = l;
      }
      const [x, y, w, h] = g.plane,
        [u, v, uw, vh] = g.rect,
        r = l.raster,
        scale = l.scale ?? 1;
      const pose = i * POSE_FLOATS;
      poses[pose] = l.x + (c * x - sine * y) * scale;
      poses[pose + 1] = l.y + (sine * x + c * y) * scale;
      poses[pose + 2] = c;
      poses[pose + 3] = sine;
      if (!sameStatic) {
        const at = i * GLYPH_FLOATS;
        data[at] = w * scale;
        data[at + 1] = h * scale;
        data[at + 2] = u / source.width;
        data[at + 3] = v / source.height;
        data[at + 4] = (u + uw) / source.width;
        data[at + 5] = (v + vh) / source.height;
        data.set(r.color, at + 6);
        data.set(r.haloColor, at + 10);
        data[at + 14] = g.rangeCss * scale;
        data[at + 15] = r.haloWidth * scale;
      }
    }
    const buffer =
      reuse?.buffer ??
      this.device.createBuffer({
        id: 'emap-sdf-glyphs',
        byteLength: data.byteLength,
        usage: Buffer.VERTEX | Buffer.COPY_DST,
      });
    let vao = reuse?.vao,
      poseBuffer = reuse?.poses;
    try {
      poseBuffer ??= this.device.createBuffer({
        id: 'emap-sdf-poses',
        byteLength: poses.byteLength,
        usage: Buffer.VERTEX | Buffer.COPY_DST,
      });
      // Both adapters consume writes synchronously. One staging allocation can
      // serve every run without being retained in Buffer initialization props.
      poseBuffer.write(poses);
      this.stats.bufferUploads++;
      this.stats.bufferUploadedBytes += poses.byteLength;
      if (!sameStatic) {
        buffer.write(data);
        this.stats.bufferUploads++;
        this.stats.bufferUploadedBytes += data.byteLength;
      }
      if (!vao) {
        vao = this.device.createVertexArray({
          shaderLayout: this.layout,
          bufferLayout: this.buffers,
        });
        if (this.backend === 'webgpu') {
          const a = vao.getBufferSlot('corners'),
            b = vao.getBufferSlot('glyphs'),
            c = vao.getBufferSlot('poses');
          if (a === null || b === null || c === null) throw new Error('Missing SDF buffer slots.');
          vao.setBuffer(a, this.quad);
          vao.setBuffer(b, buffer);
          vao.setBuffer(c, poseBuffer);
        } else {
          vao.setBuffer(0, this.quad);
          vao.setBuffer(1, poseBuffer);
          for (const location of [2, 3, 4, 5, 6]) vao.setBuffer(location, buffer);
        }
      }
      const bind = (u: Buffer): Bindings => ({
        textUniforms: u,
        atlasTexture: page.texture,
        ...(this.backend === 'webgpu' ? { atlasSampler: page.texture.sampler } : {}),
      });
      const bindings: [Bindings, Bindings] =
        reuse?.bindings[0].atlasTexture === page.texture
          ? reuse.bindings
          : [bind(this.uniforms[0]), bind(this.uniforms[1])];
      this.stats.glyphInstances += instances.length;
      if (reuse) {
        this.stats.reusedBatches++;
        reuse.bindings = bindings;
        reuse.count = instances.length;
        reuse.hasHalo = hasHalo;
        reuse.hasFill = hasFill;
        if (!sameStatic) reuse.instances = instances;
        return reuse;
      }
      this.stats.bufferAllocations += 2;
      this.stats.liveBufferBytes += bytes;
      return {
        buffer,
        poses: poseBuffer,
        vao,
        bindings,
        count: instances.length,
        bytes,
        hasHalo,
        hasFill,
        instances,
      };
    } catch (error) {
      if (!reuse) {
        try {
          vao?.destroy();
        } finally {
          try {
            poseBuffer?.destroy();
          } finally {
            buffer.destroy();
          }
        }
      }
      throw error;
    }
  }
  private releaseBatches(batches: readonly Batch[]): void {
    for (const batch of batches) this.stats.liveBufferBytes -= batch.bytes;
    cleanupGpu(
      batches.flatMap(({ vao, buffer, poses }) => [
        () => vao.destroy(),
        () => buffer.destroy(),
        () => poses.destroy(),
      ]),
    );
  }
  private clearBatches(): void {
    const batches = this.groups.flat();
    this.groups = [];
    this.stats.glyphInstances = 0;
    this.releaseBatches(batches);
  }
  clear(): void {
    this.staging = new Float32Array(0);
    this.poses = new Float32Array(0);
    this.stats.stagingBytes = 0;
    this.key = undefined;
    this.generations.clear();
    this.usedPages.clear();
    const pages = [...this.pages.values()];
    this.pages.clear();
    this.stats.liveTextureBytes = 0;
    cleanupGpu([
      () => this.clearBatches(),
      ...pages.map(
        ({ texture }) =>
          () =>
            texture.destroy(),
      ),
    ]);
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const resources = [this.pipeline, this.quad, ...this.uniforms, ...this.shaders];
    this.uniforms = [];
    this.shaders = [];
    cleanupGpu([() => this.clear(), ...resources.map((resource) => () => resource?.destroy())]);
  }
}
