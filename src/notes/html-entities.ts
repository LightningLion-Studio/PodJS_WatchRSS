import data from './html-entity-data.json';
import {htmlEntityBucket} from './html-entity-lookup';

// Keep the full enumeration available without building it on the reader path.
export const noteHtmlEntities:Readonly<Record<string,string>>=Object.assign(
 Object.create(null),...Object.keys(data).map(htmlEntityBucket),
);
