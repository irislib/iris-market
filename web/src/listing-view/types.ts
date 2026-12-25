import type {BitcoinQuote} from '../bitcoin-orders.ts';
import type {EscrowOffer} from '../escrow-offer.ts';
import type {DeliveryCost} from '../delivery-cost.ts';
import type {ListingDates} from '../listing-dates.ts';

export interface PublicListingEvent {id:string;pubkey:string;created_at:number;kind:number;tags:readonly (readonly string[])[];content:string;sig:string}
export interface ListingPresentation extends ListingDates {deliveryCost?:DeliveryCost;status?:string;externalOrder?:BitcoinQuote;escrow?:EscrowOffer;title:string;side:string;category:string;tags?:readonly string[];price:string;currency:string;location:string;geohash?:string|null;serviceAreas?:object|null;imageUrl?:string;photos?:readonly string[];description:string;author?:string;id?:string;rawEvent?:PublicListingEvent;isVariable?:boolean;variationOf?:string|null;specs?:readonly {readonly name:string;readonly value:string}[]}
export interface ListingVariationOption {listing:ListingPresentation;label:string}
export interface ListingPageOptions {
  saved?:boolean;onSave?:(listing:ListingPresentation)=>void;onBuy?:(listing:ListingPresentation)=>void;onMessage?:(listing:ListingPresentation)=>void;onAddToBasket?:(listing:ListingPresentation)=>boolean|void;onViewBasket?:()=>void;inBasket?:boolean;onProfile?:(key:string)=>void;
  variations?:readonly ListingVariationOption[];onSelectVariation?:(listing:ListingPresentation)=>void;
  priceNode:(listing:ListingPresentation,className:string)=>HTMLElement;priceText?:(value:{price:string|number;currency:string})=>string;authorRow?:(listing:ListingPresentation)=>HTMLElement;
  isPreview?:boolean;owner?:string;onCloseBitcoin?:(listing:ListingPresentation)=>Promise<void>;onEdit?:(listing:ListingPresentation)=>void;
  /** False when buyers browsing the default network cannot see this author yet. */
  discoverable?:(author:string)=>boolean;onToast?:(message:string)=>void;draftPreview?:boolean;localImage?:string;
}
