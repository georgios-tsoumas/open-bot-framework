import { Injectable } from '@nestjs/common';
import { Activity } from 'botframework-schema';

export const DUMMY_RESPONSE_TEXT = '[OBF TEST ONLY] Dummy response from the void endpoint.';

/** An in-process bot substitute, enabled explicitly per bot for testing. No external calls or LLMs. */
@Injectable()
export class DummyResponseService {
    createReply(activity: Activity): Activity | undefined {
        if (activity.type !== 'message') return undefined;
        return {
            type: 'message',
            text: DUMMY_RESPONSE_TEXT,
            channelId: activity.channelId,
            from: { ...activity.recipient, role: 'bot' },
            recipient: activity.from,
            replyToId: activity.id,
            channelData: { obfTestOnly: true, dummyResponse: true }
        } as Activity;
    }
}
