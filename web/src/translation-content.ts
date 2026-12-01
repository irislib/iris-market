import {element} from './dom.ts';
import {safeDescriptionUrl} from './description.ts';
import {translationFields} from './translation.ts';

export function translateListingTitle(listing:{title:string;description?:string}, title:HTMLElement, changed?:(value:string)=>void):HTMLElement {
  return translationFields([listing.title],([value])=>{
    title.textContent=value;
    changed?.(value);
  },{sample:[listing.title,listing.description].filter(Boolean).join('\n')});
}

/** Keep the author's text visible while checking or translating it. */
const linkPattern=/(https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]|(?:nostr:)?(?:npub|nprofile)1[02-9ac-hj-np-z]{20,})/gi;
/** Writes text with web addresses and Nostr profile ids as links, using DOM nodes only. */
export function setLinkedText(target:HTMLElement,text:string,profileHref:(id:string)=>string=id=>`/${id}`):void {
  target.replaceChildren();let last=0;
  for(const match of text.matchAll(linkPattern)){
    const value=match[0],index=match.index??0;target.append(text.slice(last,index));last=index+value.length;
    if(/^https?:/i.test(value)){
      const safe=safeDescriptionUrl(value);
      if(!safe){target.append(value);continue;}
      const link=document.createElement('a');link.textContent=value;link.href=safe;link.target='_blank';link.rel='noopener noreferrer nofollow';link.referrerPolicy='no-referrer';
      target.append(link);
    }else{
      const id=value.replace(/^nostr:/i,'');
      const link=document.createElement('a');link.textContent=id;link.href=profileHref(id);
      target.append(link);
    }
  }
  target.append(text.slice(last));
}
export function translatedParagraph(original:string, className?:string, {links=false}:{links?:boolean}={}):HTMLElement {
  const group=element('div');
  const paragraph=element('p',original,className);
  const write=(value:string)=>{if(links)setLinkedText(paragraph,value);else paragraph.textContent=value;};write(original);
  const control=translationFields([original],([value])=>write(value));
  group.append(paragraph,control);
  return group;
}
