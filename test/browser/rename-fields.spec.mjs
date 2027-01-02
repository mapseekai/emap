import { expect, test } from '@playwright/test';

test('native field renames preserve sparse attributes and sibling layers through undo and redo', async ({ page }) => {
  await page.goto('/mapseekai/emap/examples/rename-fields/?renderer=canvas2d');
  await page.waitForFunction(() => !!window.emap?.Emap);
  const result = await page.evaluate(async () => {
    const container=document.body.appendChild(document.createElement('div'));
    const map=await emap.createEditor({container,renderer:'canvas2d',preset:emap.composePresets(emap.editorPreset,{workspace:[emap.computePlugin,emap.analysisPlugin]})});
    try{
      const layer=(id,rows)=>({
        id,name:id+'-points',sourceId:'data',geometry_type:'point',layout:'XY',
        featureIds:rows.map((_,index)=>index+1),
        shapes:{featureOffsets:Uint32Array.from({length:rows.length+1},(_,i)=>i),xx:Float64Array.from(rows,(_,i)=>i),yy:new Float64Array(rows.length)},
        data:{getRecordAt:i=>rows[i],getRecords:()=>rows,getFields:()=>Array.from(new Set(rows.flatMap(Object.keys))),size:()=>rows.length},
      });
      const values = new Array(2);
      values[1] = undefined;
      const metadata = { optional: undefined, values, date: new Date(0), delta: -0 };
      await map.addSource('data',{type:'vector',format:'native',data:{kind:'vector',id:'points',name:'points',
        layers: [
          layer('first', [{ A: 1 }, { A: 2, later: 3, metadata }]),
          layer('other', [{ B: 4 }, { extra: 5 }]),
        ],
        info:{crs:emap.parseCRS('EPSG:4326')},
      }});
      const source=map.getSource('data');
      const states = [];
      const capture = () => states.push(map.getSource('data').getLayers().map(layer => ({
        id: layer.id,
        entries: map.features.page({sourceId:source.id,dataLayerId:layer.id}).items.map(row=>Object.entries(row.properties).map(([name, value]) =>
          name === 'metadata' ? [name, {
            undefinedProperty: Object.hasOwn(value, 'optional') && value.optional === undefined,
            hole: !Object.hasOwn(value.values, 0),
            undefinedSlot: Object.hasOwn(value.values, 1) && value.values[1] === undefined,
            epochDate: value.date instanceof Date && value.date.getTime() === 0,
            negativeZero: Object.is(value.delta, -0),
          }] : [name, value])),
      })));
      capture();
      const op=await map.operations.run('fields.rename',{layer:{sourceId:'data',dataLayerId:source.getLayers()[0].id},fields:{A:'B'}});
      capture();
      const undone=await map.undoAsync();
      capture();
      const redone=await map.redoAsync();
      capture();
      return {states,renamed:op.changed,undone,redone};
    } finally {
      await map.dispose();
      container.remove();
    }
  });
  const metadata = ['metadata', { undefinedProperty: true, hole: true, undefinedSlot: true, epochDate: true, negativeZero: true }];
  const [first, other] = result.states[0].map((layer) => layer.id);
  expect(first).toBeTruthy();expect(other).toBeTruthy();
  expect(first).not.toBe(other);
  const before = { id: first, entries: [[['A', 1]], [['A', 2], ['later', 3], metadata]] };
  const after = { id: first, entries: [[['B', 1]], [['B', 2], ['later', 3], metadata]] };
  const sibling = { id: other, entries: [[['B', 4]], [['extra', 5]]] };
  expect(result).toEqual({
    states: [[before, sibling], [after, sibling], [before, sibling], [after, sibling]],
    renamed: true, undone: true, redone: true,
  });
});
