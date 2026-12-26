import jsQR from 'jsqr';

/** Limits CPU and memory for camera frames. A chosen picture is looked at again in more detail: a screenshot of a
 * long payment code loses its dots when it gets small. */
export const readHandoffPicture=(source:ImageBitmap,canvas:HTMLCanvasElement)=>{
  const longest=Math.max(source.width,source.height);
  for(const size of [960,1600,2600]){
    const found=readHandoffImage(source,canvas,size);
    if(found||size>=longest)return found;
  }
};
export function readHandoffImage(source:HTMLVideoElement|ImageBitmap,canvas:HTMLCanvasElement,longest=960) {
  const width='videoWidth' in source?source.videoWidth:source.width;
  const height='videoHeight' in source?source.videoHeight:source.height;
  if(!width || !height)return;
  const scale=Math.min(1,longest/Math.max(width,height));
  canvas.width=Math.max(1,Math.round(width*scale));
  canvas.height=Math.max(1,Math.round(height*scale));
  const ctx=canvas.getContext('2d',{willReadFrequently:true});
  if(!ctx)throw Error('Image scanning is unavailable on this device.');
  ctx.drawImage(source,0,0,canvas.width,canvas.height);
  const pixels=ctx.getImageData(0,0,canvas.width,canvas.height);
  return jsQR(pixels.data,pixels.width,pixels.height,{inversionAttempts:'dontInvert'})?.data;
}
