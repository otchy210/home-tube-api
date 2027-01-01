import { Query } from '@otchy/sim-doc-db/dist/types';
import { LENGTH_TAGS, POSSIBLE_STARS, SIZE_TAGS } from '../const';
import { Json, RequestHandler, RequestMethod } from '../types';
import { BAD_REQUEST, videoValues } from '../utils/ServerResponseUtils';
import { useVideoCollection } from '../videos/VideoCollection';

const isCondition = (field: string, value: Json): value is string | string[] | number => {
    switch (field) {
        case 'names':
        case 'tags':
            return typeof value === 'string' || (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string'));
        case 'length':
            return LENGTH_TAGS.some(({ tag }) => tag === value);
        case 'size':
            return SIZE_TAGS.some(({ tag }) => tag === value);
        case 'stars':
            return POSSIBLE_STARS.some((stars) => stars === value);
        default:
            return false;
    }
};

export const searchHandler: RequestHandler & { get: RequestMethod } = {
    path: '/search',
    get: ({ params }) => {
        const videoCollection = useVideoCollection();
        const query: Query = {};
        for (const [field, value] of Object.entries(params ?? {})) {
            if (field === 'page') continue;
            if (!isCondition(field, value)) return { body: BAD_REQUEST };
            query[field] = value;
        }
        const results = Object.keys(query).length ? videoCollection.find(query) : videoCollection.getAll();
        return { body: Array.from(results, (doc) => ({ ...doc, values: videoValues(doc.values, 'summary') })) };
    },
};
