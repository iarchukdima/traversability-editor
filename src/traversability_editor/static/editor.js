'use strict';

const byId = id => document.getElementById(id);
const canvas = byId('map');
const ctx = canvas.getContext('2d');
const colors = ['#e99347', '#18af79', '#15a9ce'];
const modeLabels = ['Blocked', 'Normal', 'Terrain only'];
const draftClasses = new Map([['normal',1],['terrain',2],['block',0]]);
const editActions = new Set(['delete',...draftClasses.keys()]);
const selection = new Set();
const radians = Math.PI / 180;
const defaultAzimuth = 25 * radians;
const defaultElevation = 35 * radians;
function viewAxes(azimuth, elevation) {
  const c = Math.cos(azimuth), s = Math.sin(azimuth);
  const rise = Math.sin(elevation), run = Math.cos(elevation);
  return {right:[c,s,0], down:[s*rise,-c*rise,-run], front:[s*run,-c*run,rise]};
}
const state = {
  dataset: null, draft: new Map(), saved: '', savedClasses: new Map(),
  cloud: new Float32Array(), showMap: true, showCloud: false, heightRange: [-Infinity, Infinity],
  fills: new Map(), columns: new Map(),
  history: [], visible: [], drawn: [], width: 1, height: 1, center: [0, 0], scale: 1,
  tilted: false, all: false, tool: 'select', space: false, drag: null, pending: false, paint: 0,
  azimuth: defaultAzimuth, elevation: defaultElevation, focusDepth: 0,
  axes: viewAxes(defaultAzimuth, defaultElevation),
};

function dot(a, b) {
  return a[0]*b[0] + a[1]*b[1] + a[2]*b[2];
}
function position(point) {
  if (!state.tilted) return [point[0], -point[1]];
  return [dot(state.axes.right,point), dot(state.axes.down,point)];
}
function viewDepth(point) {
  return state.tilted ? dot(state.axes.front,point) : point[2];
}
function pixels(point) {
  const [x,y] = position(point);
  return [state.width/2 + (x-state.center[0])*state.scale, state.height/2 + (y-state.center[1])*state.scale];
}
function patchFor(id) {
  return id >= 0 ? state.dataset.patches[id] : state.fills.get(id).patch;
}
function gridCell(point) {
  const {origin,resolution} = state.dataset;
  return origin.map((o,i) => Math.round((point[i]-o)/resolution-.5));
}
function visibleFills() {
  const [bottom,top] = state.heightRange;
  return [...new Set([...selection,...state.draft.keys()])].filter(id => {
    if (id>=0 || state.draft.get(id)==='delete') return false;
    const z = patchFor(id)[2];
    return z>=bottom && z<=top;
  });
}
function visibleIds() {
  return state.visible.concat(visibleFills());
}
function selectHeight() {
  if (!state.dataset) return;
  const middle = byId('level').valueAsNumber;
  const band = byId('band').valueAsNumber;
  if (Number.isFinite(middle) && Number.isFinite(band) && band>0) {
    byId('level-slider').value = middle;
    state.heightRange = state.all ? [-Infinity,Infinity] : [middle-band/2,middle+band/2];
  }
  const [bottom,top] = state.heightRange;
  state.visible = [];
  state.columns.clear();
  for (const [id,patch] of state.dataset.patches.entries()) {
    if (state.draft.get(id)!=='delete' && patch[2] >= bottom && patch[2] <= top) {
      state.visible.push(id);
      const key = gridCell(patch).join(',');
      if (!state.columns.has(key)) state.columns.set(key,[]);
      state.columns.get(key).push(patch);
    }
  }
  if (!state.tilted) state.visible.sort((a,b) => patchFor(a)[2]-patchFor(b)[2] || a-b);
  drawSoon();
}
function forEachCloudPoint(visit) {
  if (!state.showCloud) return;
  const [bottom,top] = state.heightRange;
  const points = state.cloud;
  const point = [0,0,0];
  for (let i=0; i<points.length; i+=3) {
    const z = points[i+2];
    if (z < bottom || z > top) continue;
    point[0] = points[i];
    point[1] = points[i+1];
    point[2] = z;
    visit(point);
  }
}
function fit() {
  const low = [Infinity, Infinity], high = [-Infinity, -Infinity];
  let near = -Infinity, far = Infinity;
  function extend(point) {
    const p = position(point);
    const depth = viewDepth(point);
    near = Math.max(near,depth);
    far = Math.min(far,depth);
    for (let i=0; i<2; i++) {
      low[i] = Math.min(low[i],p[i]);
      high[i] = Math.max(high[i],p[i]);
    }
  }
  if (state.showMap && state.dataset) {
    for (const id of visibleIds()) extend(patchFor(id));
  }
  forEachCloudPoint(extend);
  if (near === -Infinity) return;
  state.center = low.map((x,i) => (x+high[i])/2);
  state.focusDepth = (near+far)/2;
  const pad = state.dataset.resolution*2;
  state.scale = Math.min(state.width*.88/(high[0]-low[0]+pad),state.height*.86/(high[1]-low[1]+pad));
  drawSoon();
}
function orbitPivot() {
  // Use the visible surface nearest the center as the focus plane so a
  // zoomed-in area stays in view while the camera turns.
  let depth = state.focusDepth, distance = Infinity;
  for (const {id,p} of state.drawn) {
    const d = (p[0]-state.width/2)**2 + (p[1]-state.height/2)**2;
    if (d <= distance) {
      distance = d;
      depth = viewDepth(patchFor(id));
    }
  }
  const {right,down,front} = state.axes;
  const [x,y] = state.center;
  return right.map((r,i) => x*r+y*down[i]+depth*front[i]);
}
function rotateView(dx, dy, pivot) {
  state.azimuth = (state.azimuth+dx*.008) % (2*Math.PI);
  state.elevation = Math.min(89*radians,Math.max(8*radians,state.elevation-dy*.008));
  state.axes = viewAxes(state.azimuth,state.elevation);
  state.center = position(pivot);
  state.focusDepth = viewDepth(pivot);
  drawSoon();
}
function drawSoon() {
  if (!state.paint) state.paint = requestAnimationFrame(draw);
}
function drawCloud() {
  ctx.fillStyle = '#bcced4a0';
  forEachCloudPoint(point => {
    const [x,y] = pixels(point);
    if (x>=0 && y>=0 && x<state.width && y<state.height) ctx.fillRect(x-1,y-1,2,2);
  });
}
function drawPatches() {
  const half = state.dataset.resolution*.48;
  const offsets = [[-half,-half],[half,-half],[half,half],[-half,half]];
  const onscreen = [];
  for (const id of visibleIds()) {
    const patch = patchFor(id);
    const p = pixels(patch);
    const r = 2*half*state.scale*(1+Math.abs(patch[3])+Math.abs(patch[4]));
    if (p[0]+r<0 || p[1]+r<0 || p[0]-r>state.width || p[1]-r>state.height) continue;
    onscreen.push({id,p,depth:viewDepth(patch)});
  }
  if (state.tilted) onscreen.sort((a,b) => a.depth-b.depth || a.id-b.id);
  const opacity = state.showCloud ? .65 : 1;
  for (const {id,p} of onscreen) {
    const [x,y,z,gx,gy,mode] = patchFor(id);
    const poly = offsets.map(([dx,dy]) => pixels([x+dx,y+dy,z+gx*dx+gy*dy]));
    const [a,b,,d] = poly;
    const area = (b[0]-a[0])*(d[1]-a[1]) - (b[1]-a[1])*(d[0]-a[0]);
    if (Math.abs(area)<1e-6) continue;
    const selected = selection.has(id);
    const staged = state.draft.has(id);
    const color = state.savedClasses.get(id) ?? (staged ? draftClasses.get(state.draft.get(id)) : mode);
    ctx.beginPath();
    ctx.moveTo(...poly[0]);
    for (const vertex of poly.slice(1)) ctx.lineTo(...vertex);
    ctx.closePath();
    ctx.fillStyle = id<0 && !staged ? '#567477' : colors[color];
    ctx.globalAlpha = opacity;
    ctx.fill();
    ctx.globalAlpha = 1;
    if (staged || selected) {
      ctx.strokeStyle = selected ? '#e6fffb' : '#102126';
      ctx.lineWidth = selected ? 1.7 : 1.1;
      ctx.stroke();
    }
    state.drawn.push({id,p,poly});
  }
}
function draw() {
  state.paint = 0;
  const ratio = devicePixelRatio || 1;
  const box = canvas.getBoundingClientRect();
  state.width = box.width;
  state.height = box.height;
  if (canvas.width !== Math.round(box.width*ratio) || canvas.height !== Math.round(box.height*ratio)) {
    canvas.width = Math.round(box.width*ratio);
    canvas.height = Math.round(box.height*ratio);
  }
  ctx.setTransform(ratio,0,0,ratio,0,0);
  ctx.clearRect(0,0,state.width,state.height);
  state.drawn = [];
  if (!state.dataset) return;
  if (state.showCloud) drawCloud();
  if (state.showMap) drawPatches();
  if (state.showMap && state.drag?.type === 'select' && state.drag.moved) {
    const {start,at} = state.drag;
    ctx.fillStyle = '#a9e5e229';
    ctx.strokeStyle = '#d0ffef';
    ctx.lineWidth = 1;
    ctx.fillRect(start[0],start[1],at[0]-start[0],at[1]-start[1]);
    ctx.strokeRect(start[0],start[1],at[0]-start[0],at[1]-start[1]);
  }
}
function hit(at) {
  for (let i=state.drawn.length-1; i>=0; i--) {
    const {poly,id} = state.drawn[i];
    if (state.draft.get(id)==='delete') continue;
    let positive = false, negative = false;
    for (let j=0; j<poly.length; j++) {
      const a = poly[j], b = poly[(j+1)%poly.length];
      const cross = (b[0]-a[0])*(at[1]-a[1]) - (b[1]-a[1])*(at[0]-a[0]);
      positive ||= cross > .001;
      negative ||= cross < -.001;
    }
    if (!(positive && negative)) return id;
  }
  return null;
}
function atPointer(event) {
  const box = canvas.getBoundingClientRect();
  return [event.clientX-box.left,event.clientY-box.top];
}
function projectedPatchCount() {
  let count = state.dataset.patches.length;
  for (const [id,action] of state.draft) {
    if (id>=0 && action==='delete') count--;
    if (id<0 && action!=='delete') count++;
  }
  return count;
}
function refresh() {
  byId('count').value = String(selection.size);
  for (const id of ['normal','terrain','block','clear']) byId(id).disabled = !selection.size || state.pending;
  byId('delete').disabled = state.pending || ![...selection].some(id => id>=0 || state.draft.has(id));
  byId('undo').disabled = !state.history.length || state.pending;
  byId('save').disabled = state.pending || !state.draft.size || serialize()===state.saved;
  byId('download-draft').disabled = !state.dataset || !state.draft.size || state.pending;
  byId('open-draft').disabled = !state.dataset || state.pending;
  if (state.dataset) {
    const total = projectedPatchCount(), limit = state.dataset.patch_limit;
    byId('patch-budget').value = `${total.toLocaleString()} / ${limit.toLocaleString()} patches`;
  }
  drawSoon();
}
function serialize() {
  const edits = [], fills = [];
  for (const [id,action] of [...state.draft].sort((a,b) => a[0]-b[0])) {
    if (id>=0) edits.push([id,action]);
    else {
      const {cell,patch} = state.fills.get(id);
      fills.push([id,...cell,...patch.slice(2,5),action]);
    }
  }
  return JSON.stringify({edits,fills});
}
function savePayload(submission=serialize()) {
  return {revision:state.dataset.revision,...JSON.parse(submission)};
}
function restoreDraft(contents) {
  const payload = JSON.parse(contents);
  if (!payload || !Array.isArray(payload.edits) || !Array.isArray(payload.fills)) {
    throw new Error('Choose a traversability draft file.');
  }
  if (payload.revision!==state.dataset.revision) throw new Error('Open the map revision this draft was saved from.');
  const edits = new Map();
  for (const row of payload.edits) {
    if (!Array.isArray(row) || row.length!==2) throw new Error('Invalid patch edit in draft.');
    const [id,action] = row;
    if (!Number.isInteger(id) || id<0 || id>=state.dataset.patches.length || edits.has(id) || !editActions.has(action)) {
      throw new Error('Invalid or duplicate patch edit in draft.');
    }
    edits.set(id,action);
  }
  const fillIds = new Set();
  const coordinateLimit = 3.4028234663852886e38;
  for (const row of payload.fills) {
    if (!Array.isArray(row) || row.length!==7) throw new Error('Invalid new patch in draft.');
    const [id,i,j,z,gx,gy,action] = row;
    if (!Number.isSafeInteger(id) || id>=0 || fillIds.has(id) || ![i,j].every(withinGrid)
        || ![z,gx,gy].every(value=>Number.isFinite(value) && Math.abs(value)<=coordinateLimit)
        || !editActions.has(action)) {
      throw new Error('Invalid or duplicate new patch in draft.');
    }
    fillIds.add(id);
  }
  // Validate the full file before changing the current selection and draft.
  state.history.push(new Map(state.draft));
  for (const [,i,j,z,gx,gy,action] of payload.fills) {
    const cell = [i,j];
    edits.set(addFill(cell,[...gridCenter(cell),z,gx,gy,0]),action);
  }
  state.draft = edits;
  state.savedClasses.clear();
  selection.clear();
  selectHeight();
  byId('status').value = `${edits.size.toLocaleString()} staged edits restored.`;
  refresh();
}
byId('download-draft').addEventListener('click',()=>{
  const file = new Blob([JSON.stringify(savePayload())],{type:'application/json'});
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'traversability-draft.json';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(()=>URL.revokeObjectURL(url),30000);
});
byId('open-draft').addEventListener('click',()=>byId('draft-file').click());
byId('draft-file').addEventListener('change',async event=>{
  const input = event.target;
  const file = input.files[0];
  input.value = '';
  if (!file || state.pending) return;
  state.pending = true;
  refresh();
  try {
    restoreDraft(await file.text());
  } catch (error) {
    byId('status').value = error.message;
  } finally {
    state.pending = false;
    refresh();
  }
});
function mapPoint([x,y],z) {
  const u = state.center[0]+(x-state.width/2)/state.scale;
  const v = state.center[1]+(y-state.height/2)/state.scale;
  if (!state.tilted) return [u,-v];
  const {right,down} = state.axes;
  const across = (v-down[2]*z)/Math.sin(state.elevation);
  return [right[0]*u+right[1]*across, right[1]*u-right[0]*across];
}
function markedHeight(ids) {
  let total = 0, count = 0;
  for (const id of ids) {
    if (id<0 && (!state.draft.has(id) || state.draft.get(id)==='delete')) continue;
    total += patchFor(id)[2];
    count++;
  }
  return count ? total/count : null;
}
function fillLayer(at,picked,level,halfBand,average) {
  let [bottom,top] = state.heightRange;
  if (!state.tilted) return {level,bottom,top,anchor:null};
  if (average!==null) return {level:average,bottom:average,top:average,anchor:null,flat:true};
  let anchor = null;
  let distance = picked.length ? Infinity : 3*state.dataset.resolution*state.scale;
  const candidates = picked.length ? picked.map(id => ({id,p:pixels(patchFor(id))})) : state.drawn;
  for (const {id,p} of candidates) {
    const d = Math.hypot(p[0]-at[0],p[1]-at[1]);
    if (d<=distance) {
      anchor = patchFor(id);
      distance = d;
    }
  }
  level = anchor?.[2] ?? level;
  if (state.all) {
    bottom = level;
    top = level;
    for (const id of picked) {
      const z = patchFor(id)[2];
      bottom = Math.min(bottom,z);
      top = Math.max(top,z);
    }
    const padding = Math.max(state.dataset.resolution,Number.isFinite(halfBand) ? halfBand : 0);
    bottom -= padding;
    top += padding;
  }
  return {level,bottom,top,anchor};
}
function cellAt(at,layer) {
  const base = mapPoint(at,layer.level);
  if (!layer.anchor) return gridCell(base);
  const [x,y,,gx,gy] = layer.anchor;
  const higher = mapPoint(at,layer.level+1);
  const denominator = 1-gx*(higher[0]-base[0])-gy*(higher[1]-base[1]);
  if (Math.abs(denominator)<1e-5) return gridCell(base);
  const z = layer.level+(gx*(base[0]-x)+gy*(base[1]-y))/denominator;
  return gridCell(z>=layer.bottom && z<=layer.top ? mapPoint(at,z) : base);
}
function withinGrid(index) {
  return Number.isSafeInteger(index) && Math.abs(index)<2**31;
}
function gridCenter(cell) {
  const {origin,resolution} = state.dataset;
  return cell.map((v,k) => origin[k]+(v+.5)*resolution);
}
function fillGeometry(cell,{level,bottom,top,flat}) {
  const {resolution} = state.dataset;
  const [i,j] = cell;
  const [px,py] = gridCenter(cell);
  if (flat) return [px,py,level,0,0,0];
  // Continue a nearby visible surface or use the selected height center.
  let nearest = null, score = Infinity;
  for (let dy=-2;dy<=2;dy++) for (let dx=-2;dx<=2;dx++) {
    if (dx===0 && dy===0) continue;
    for (const point of state.columns.get(`${i+dx},${j+dy}`) ?? []) {
      if (point[2]<bottom || point[2]>top) continue;
      const distance = Math.hypot(point[0]-px,point[1]-py);
      const rank = distance+Math.min(Math.abs(point[2]-level),1)*1e-6;
      if (distance<=2*resolution+1e-8 && rank<score) {
        nearest=point;
        score=rank;
      }
    }
  }
  const gx=nearest?.[3] ?? 0, gy=nearest?.[4] ?? 0;
  let z=nearest ? nearest[2]+(px-nearest[0])*gx+(py-nearest[1])*gy : level;
  if (nearest && (z<bottom || z>top)) z=nearest[2];
  return [px,py,z,gx,gy,0];
}
function addFill(cell,patch) {
  const id=-1-state.fills.size;
  state.fills.set(id,{cell,patch});
  return id;
}
function sameFillLayer(a,b) {
  return !state.tilted || Math.abs(a[2]-b[2])<=state.dataset.resolution/2;
}
function insideBox([x,y],low,high) {
  return x>=low[0]-1e-7 && y>=low[1]-1e-7 && x<=high[0]+1e-7 && y<=high[1]+1e-7;
}
function fillArea(low,high,layer,occupied) {
  const {origin,resolution,patch_limit} = state.dataset;
  // A cell can land anywhere between the layer's two heights. Bound its XY
  // candidates by both projected rectangles, then use its actual elevation.
  const corners = [];
  for (const z of state.tilted ? [layer.bottom,layer.top] : [0]) {
    for (const x of [low[0],high[0]]) for (const y of [low[1],high[1]]) corners.push(mapPoint([x,y],z));
  }
  const min = origin.map((v,i) => Math.ceil((Math.min(...corners.map(p=>p[i]))-v)/resolution-.5-1e-9));
  const max = origin.map((v,i) => Math.floor((Math.max(...corners.map(p=>p[i]))-v)/resolution-.5+1e-9));
  if (min.some((v,i) => v>max[i])) return [];
  if (![...min,...max].every(withinGrid)
      || (max[0]-min[0]+1)*(max[1]-min[1]+1)>patch_limit) {
    byId('status').value = 'Selection spans too much grid area. Use a smaller box or a narrower height band.';
    return null;
  }
  const ids = [];
  for (let j=min[1];j<=max[1];j++) for (let i=min[0];i<=max[0];i++) {
    const cell = [i,j];
    const key = cell.join(',');
    const existing = state.columns.get(key) ?? [];
    const staged = occupied.get(key) ?? [];
    if (!state.tilted && (existing.length || staged.length)) continue;
    const patch = fillGeometry(cell,layer);
    if (!insideBox(pixels(patch),low,high) || existing.some(other=>sameFillLayer(patch,other))
        || staged.some(id=>sameFillLayer(patch,patchFor(id)))) continue;
    ids.push(addFill(cell,patch));
  }
  return ids;
}
function dragSelect(drag) {
  const level = byId('level').valueAsNumber;
  const halfBand = byId('band').valueAsNumber/2;
  const canFill = !drag.remove && Number.isFinite(level)
    && (state.all || halfBand>0);
  if (!drag.moved) {
    let id = hit(drag.at);
    if (id===null && canFill) {
      const average = state.tilted ? markedHeight(selection) : null;
      const layer = fillLayer(drag.at,[],level,halfBand,average);
      const cell = cellAt(drag.at,layer);
      const key = cell.join(',');
      if (cell.every(withinGrid)) {
        const patch = fillGeometry(cell,layer);
        if (!(state.columns.get(key) ?? []).some(other=>sameFillLayer(patch,other))) {
          id = visibleFills().find(candidate => state.fills.get(candidate).cell.join(',')===key
            && sameFillLayer(patch,patchFor(candidate))) ?? addFill(cell,patch);
        }
      }
    }
    if (id===null) {
      if (!drag.add && !drag.remove) selection.clear();
    } else if (drag.remove || (!drag.add && selection.has(id))) selection.delete(id);
    else selection.add(id);
    return;
  }
  const low = drag.start.map((v,i) => Math.max(0,Math.min(v,drag.at[i])));
  const high = drag.start.map((v,i) => Math.min([state.width,state.height][i],Math.max(v,drag.at[i])));
  const visibleNew = visibleFills();
  const picked = state.visible.concat(visibleNew).filter(id=>insideBox(pixels(patchFor(id)),low,high));
  let added = [];
  if (canFill) {
    const occupied = new Map();
    for (const id of visibleNew) {
      const key = state.fills.get(id).cell.join(',');
      if (!occupied.has(key)) occupied.set(key,[]);
      occupied.get(key).push(id);
    }
    const center = low.map((v,i)=>(v+high[i])/2);
    const references = drag.add ? new Set([...selection,...picked]) : picked;
    const average = state.tilted ? markedHeight(references) : null;
    added = fillArea(low,high,fillLayer(center,picked,level,halfBand,average),occupied);
    if (added===null) return;
  }
  if (!drag.add && !drag.remove) selection.clear();
  for (const id of picked.concat(added)) {
    if (drag.remove) selection.delete(id); else selection.add(id);
  }
}
canvas.addEventListener('pointerdown', event => {
  if (!state.dataset || state.pending || state.drag || ![0,1,2].includes(event.button)) return;
  const at = atPointer(event);
  const type = state.space || event.button!==0 ? 'pan' : state.tool;
  if (type==='select' && !state.showMap) return;
  state.drag = {type,pointer:event.pointerId,start:at,at,add:event.shiftKey,remove:event.altKey,
    moved:false,pivot:type==='orbit' ? orbitPivot() : null};
  updateMapCursor();
  canvas.setPointerCapture(event.pointerId);
  event.preventDefault();
});
canvas.addEventListener('pointermove', event => {
  const at = atPointer(event);
  const drag = state.drag;
  if (drag && drag.pointer!==event.pointerId) return;
  if (!drag) {
    const id = hit(at);
    byId('hover').value = id===null ? '' : patchFor(id).slice(0,3).map(x=>x.toFixed(3)).join('  ')
      + ' m · ' + (id<0 && !state.draft.has(id) ? 'Empty cell'
        : modeLabels[state.savedClasses.get(id) ?? draftClasses.get(state.draft.get(id)) ?? patchFor(id)[5]]);
    return;
  }
  drag.moved ||= Math.hypot(at[0]-drag.start[0],at[1]-drag.start[1])>=5;
  if (drag.type==='pan') {
    state.center[0] -= (at[0]-drag.at[0])/state.scale;
    state.center[1] -= (at[1]-drag.at[1])/state.scale;
  }
  if (drag.type==='orbit') {
    if (!drag.moved) return;
    rotateView(at[0]-drag.at[0],at[1]-drag.at[1],drag.pivot);
  }
  drag.at = at;
  drawSoon();
});
canvas.addEventListener('pointerup', event => {
  const drag = state.drag;
  if (drag?.pointer!==event.pointerId) return;
  if (state.showMap && (drag.type==='select' || (drag.type==='orbit' && !drag.moved))) {
    drag.at=atPointer(event);
    dragSelect(drag);
  }
  state.drag = null;
  updateMapCursor();
  refresh();
});
function cancelDrag(event) {
  if (state.drag?.pointer!==event.pointerId) return;
  state.drag = null;
  updateMapCursor();
  drawSoon();
}
canvas.addEventListener('pointercancel', cancelDrag);
canvas.addEventListener('lostpointercapture', cancelDrag);
canvas.addEventListener('pointerleave', () => { byId('hover').value=''; });
canvas.addEventListener('contextmenu', event => event.preventDefault());
canvas.addEventListener('wheel', event => {
  event.preventDefault();
  if (!state.dataset) return;
  const [x,y] = atPointer(event);
  const next = Math.min(4200,Math.max(1,state.scale*Math.exp(-Math.sign(event.deltaY)*.15)));
  state.center[0] += (x-state.width/2)*(1/state.scale-1/next);
  state.center[1] += (y-state.height/2)*(1/state.scale-1/next);
  state.scale = next;
  drawSoon();
}, {passive:false});
new ResizeObserver(drawSoon).observe(canvas);

function levelSelectedFills() {
  const newIds = [...selection].filter(id=>id<0 && !state.draft.has(id));
  if (!newIds.length) return;
  const average = markedHeight(selection);
  if (average===null) return;
  // Shift and Alt can change the reference patches after the gaps were picked.
  const occupied = new Set();
  for (const [id,action] of state.draft) {
    if (id>=0 || action==='delete') continue;
    const {cell,patch} = state.fills.get(id);
    if (Math.abs(patch[2]-average)<=state.dataset.resolution/2) occupied.add(cell.join(','));
  }
  for (const id of newIds) {
    const {cell,patch:[x,y]} = state.fills.get(id);
    const patch = [x,y,average,0,0,0];
    const key = cell.join(',');
    if (occupied.has(key) || (state.columns.get(key) ?? []).some(other=>sameFillLayer(patch,other))) {
      selection.delete(id);
      continue;
    }
    state.fills.set(id,{cell,patch});
    occupied.add(key);
  }
}
function staged(action) {
  if (!selection.size || state.pending) return;
  if (state.tilted && action!=='delete') levelSelectedFills();
  state.history.push(new Map(state.draft));
  for (const id of selection) {
    if (action==='delete' && id<0 && !state.draft.has(id)) continue;
    state.draft.set(id,action);
    state.savedClasses.delete(id);
  }
  selection.clear();
  if (action==='delete') selectHeight();
  byId('status').value = state.draft.size + ' staged patches. Save to apply edits.';
  refresh();
}
function undo() {
  if (!state.history.length || state.pending) return;
  state.draft = state.history.pop();
  state.savedClasses.clear();
  selectHeight();
  byId('status').value = state.draft.size + ' staged patches.';
  refresh();
}
for (const action of editActions) byId(action).addEventListener('click',()=>staged(action));
byId('undo').addEventListener('click',undo);
byId('clear').addEventListener('click',()=>{selection.clear();refresh();});
function updateMapCursor() {
  canvas.classList.toggle('inspecting',!state.showMap);
  canvas.classList.toggle('panning',state.space || state.tool!=='select');
  canvas.classList.toggle('dragging',!!state.drag && state.drag.type!=='select');
}
for (const [id,layer] of [['show-map','showMap'],['show-cloud','showCloud']]) {
  byId(id).addEventListener('click',()=>{
    state[layer] = !state[layer];
    byId(id).setAttribute('aria-pressed',state[layer]);
    if (!state.showMap) {
      state.drawn = [];
      byId('hover').value = '';
    }
    updateMapCursor();
    drawSoon();
  });
}
function setMapTool(tool) {
  state.tool = tool;
  for (const id of ['pan','orbit']) byId(id).setAttribute('aria-pressed',id===tool);
  updateMapCursor();
}
for (const id of ['pan','orbit']) byId(id).addEventListener('click',()=>{
  setMapTool(state.tool===id ? 'select' : id);
});
byId('orbit').addEventListener('keydown',event=>{
  const steps = {ArrowLeft:[-18,0],ArrowRight:[18,0],ArrowUp:[0,-18],ArrowDown:[0,18]};
  const step = steps[event.key];
  if (!step || !state.dataset || !state.tilted || state.drag) return;
  event.preventDefault();
  rotateView(...step,orbitPivot());
});
byId('fit').addEventListener('click',fit);
for (const id of ['top','tilted']) byId(id).addEventListener('click',()=>{
  state.tilted=id==='tilted';
  byId('top').setAttribute('aria-pressed',!state.tilted);
  byId('tilted').setAttribute('aria-pressed',state.tilted);
  byId('orbit').hidden=!state.tilted;
  byId('tilted-fill-help').hidden=!state.tilted;
  if (state.tilted) {
    state.azimuth = defaultAzimuth;
    state.elevation = defaultElevation;
    state.axes = viewAxes(state.azimuth,state.elevation);
  } else if (state.tool==='orbit') setMapTool('select');
  selectHeight();
  fit();
});
for (const id of ['level','band']) byId(id).addEventListener('input',selectHeight);
byId('level-slider').addEventListener('input',()=>{
  byId('level').value=byId('level-slider').value;
  selectHeight();
});
byId('all').addEventListener('click',()=>{
  state.all=!state.all;
  byId('all').setAttribute('aria-pressed',state.all);
  selectHeight();
  fit();
});
window.addEventListener('keydown',event=>{
  if (event.target.matches('input, button')) return;
  if (event.code==='Space') { state.space=true; updateMapCursor(); event.preventDefault(); }
  if (event.key==='Escape') { selection.clear(); refresh(); }
  if ((event.ctrlKey||event.metaKey) && event.key.toLowerCase()==='z') { event.preventDefault(); undo(); }
});
window.addEventListener('keyup',event=>{
  if (event.code==='Space') { state.space=false; updateMapCursor(); }
});
window.addEventListener('blur',()=>{state.space=false;updateMapCursor();});
byId('save').addEventListener('click',async()=>{
  const submission = serialize();
  state.pending = true;
  byId('status').value = 'Saving the manual patch edits…';
  refresh();
  try {
    const response = await fetch('save',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(savePayload(submission))});
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    state.saved = submission;
    state.savedClasses = new Map(result.states);
    let deleted=0, changed=0, matched=0, created=0, blocked=0, alreadyBlocked=0;
    for (const item of result.outcomes) {
      if (item.status==='deleted') deleted++;
      else if (item.status==='blocked') {
        if (item.changed) blocked++; else alreadyBlocked++;
        if (item.created) created++;
      } else {
        if (item.mode_changed) {
          if (item.created) created++; else changed++;
        } else matched++;
      }
    }
    const totals = [deleted && deleted+' deleted',blocked && blocked+' marked blocked',
      alreadyBlocked && alreadyBlocked+' already blocked',created && created+' created',changed && changed+' changed mode',
      matched && matched+' already matched']
      .filter(Boolean).join(' · ');
    const saveStatus = result.path ? 'Saved.' : 'All patches already match.';
    byId('status').value = [saveStatus,totals].filter(Boolean).join(' ');
    byId('path').value = result.path || '';
    byId('copy').hidden = !result.path;
  } catch (error) {
    byId('status').value = error.message;
  } finally {
    state.pending=false;
    refresh();
  }
});
byId('copy').addEventListener('click',async()=>{
  await navigator.clipboard.writeText(byId('path').value);
  byId('copy').textContent='Copied';
  setTimeout(()=>{byId('copy').textContent='Copy saved path';},1200);
});

async function loadCloud() {
  try {
    const response = await fetch('cloud');
    if (!response.ok) throw new Error();
    const data = await response.arrayBuffer();
    if (!data.byteLength || data.byteLength % 12) throw new Error();
    state.cloud = new Float32Array(data);
    state.showCloud = true;
    byId('show-cloud').disabled = false;
    byId('show-cloud').setAttribute('aria-pressed','true');
  } catch {
    byId('cloud-status').value = 'The point cloud could not be displayed.';
  }
}
async function load() {
  try {
    const response = await fetch('map');
    if (!response.ok) throw new Error('The map could not be opened.');
    const dataset=await response.json();
    await loadCloud();
    state.dataset=dataset;
    byId('show-map').disabled = false;
    const bins=new Map();
    let minZ=Infinity, maxZ=-Infinity;
    for (const p of state.dataset.patches) {
      minZ=Math.min(minZ,p[2]);
      maxZ=Math.max(maxZ,p[2]);
      if (p[5]!==1) continue;
      const k=Math.round(p[2]/.25);
      bins.set(k,(bins.get(k)||0)+1);
    }
    const popular=[...bins].sort((a,b)=>b[1]-a[1])[0];
    const base=popular ? popular[0]*.25 : state.dataset.patches[0][2];
    for (let i=2;i<state.cloud.length;i+=3) {
      minZ=Math.min(minZ,state.cloud[i]);
      maxZ=Math.max(maxZ,state.cloud[i]);
    }
    const range=byId('level-slider');
    range.min=minZ;
    range.max=maxZ;
    byId('level').value=base.toFixed(2);
    byId('map-name').textContent=state.dataset.name+' · '+state.dataset.frame+' · Manual edits (offline)';
    byId('tilted-fill-help').hidden=!state.tilted;
    byId('status').value='Select patches to begin.';
    state.width=canvas.clientWidth;
    state.height=canvas.clientHeight;
    selectHeight();
    fit();
    refresh();
  } catch (error) { byId('status').value=error.message; }
}
load();
