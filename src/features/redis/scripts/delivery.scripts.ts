// Atomic Redis operations. Keep policy decisions in the TypeScript services.

export const claimAttempt = `if redis.call('GET',KEYS[3]) ~= ARGV[1] then return -1 end
                     local state=redis.call('GET',KEYS[1]);
                     if state and state~='started' and state~='retrying' then return 0 end
                     local count=tonumber(redis.call('HGET',KEYS[2],'attempts') or '0');
                     if count >= tonumber(ARGV[4]) then return 0 end
                     count=count+1;
                     redis.call('HSET',KEYS[2],'attempts',count,'nextAttemptAt',ARGV[3],'outcome','uncertain');
                     redis.call('EXPIRE',KEYS[2],ARGV[2]);
                     redis.call('SET',KEYS[1],'started','EX',ARGV[2]); return count`;

export const recordAttemptOutcome = `if redis.call('GET',KEYS[3]) ~= ARGV[5] then return 0 end
                             redis.call('SET',KEYS[1],ARGV[1],'EX',ARGV[2]);
                             redis.call('HSET',KEYS[2],'nextAttemptAt',ARGV[3],'outcome',ARGV[4]);
                             redis.call('EXPIRE',KEYS[2],ARGV[2]); return 1`;

export const releaseOwner =
    "if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0";

export const finalizeDelivery = `local attempt = redis.call('GET',KEYS[1]); local state = ARGV[1];
             if attempt == 'acknowledged' or attempt == 'rejected' then state = attempt end
             local prior = redis.call('GET',KEYS[2]);
             redis.call('SET',KEYS[2],cjson.encode({state=state,updatedAt=tonumber(ARGV[2])}),'EX',ARGV[3]);
             redis.call('ZREM',KEYS[3],ARGV[4]);
             redis.call('PUBLISH',ARGV[6],ARGV[5]); return {state, prior or ''}`;
