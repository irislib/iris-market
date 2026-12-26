import test from 'node:test';
import assert from 'node:assert/strict';
import {readHandoffImage,readHandoffPicture} from '../src/orders-view/handoff-image.ts';

/** A blank picture: what matters here is how closely it is looked at. */
function look(read,width,height) {
  const sizes=[],canvas={getContext:()=>({drawImage(){sizes.push([canvas.width,canvas.height]);},getImageData:(x,y,w,h)=>({data:new Uint8ClampedArray(w*h*4).fill(255),width:w,height:h})})};
  assert.equal(read({width,height},canvas),undefined);return sizes;
}
test('a chosen picture is looked at again in more detail, because a long code in a screenshot is small',()=>{
  assert.deepEqual(look(readHandoffPicture,1080,2400),[[432,960],[720,1600],[1080,2400]]);
  assert.deepEqual(look(readHandoffPicture,600,800),[[600,800]],'already whole');
  assert.deepEqual(look(readHandoffPicture,4000,3000).at(-1),[2600,1950],'never more than this');
  assert.deepEqual(look(readHandoffImage,1920,1080),[[960,540]],'a camera frame is read once');
});
