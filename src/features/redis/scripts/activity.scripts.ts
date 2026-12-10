// Atomic Redis operations. Keep policy decisions in the TypeScript services.

export const publishActivity = `local existing = redis.call('GET', KEYS[2])
             if existing then return existing end
             local id = redis.call('XADD', KEYS[1], '*', 'seq', ARGV[1], 'activity', ARGV[2])
             local milliseconds = tonumber(string.match(id, '^(%d+)-'))
             local cutoff = string.format('%.0f', math.max(0, milliseconds - tonumber(ARGV[3]))) .. '-0'
             redis.call('XTRIM', KEYS[1], 'MINID', cutoff)
             redis.call('PEXPIRE', KEYS[1], ARGV[3])
             local message = '{"seq":' .. ARGV[1] .. ',"cursor":"v2:' .. id .. '","activity":' .. ARGV[2] .. '}'
             redis.call('PUBLISH', ARGV[4], message)
             redis.call('SET', KEYS[2], id, 'PX', ARGV[3])
             return id`;
