import { adaptiveDecision } from './adaptive-telemetry';
// Atomic Redis operations. Keep policy decisions in the TypeScript services.
const clock = `local t=redis.call('TIME'); local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000);`;
// Preserve the prior model at whichever atomic writer wins the upgrade.
const backupUpgrade = `
local function backupUpgrade(key,beforeRaw,afterRaw,ttl)
  local okBefore,before=pcall(cjson.decode,beforeRaw); local okAfter,after=pcall(cjson.decode,afterRaw)
  if okBefore and okAfter and type(before)=='table' and type(after)=='table' and after.operator and not before.operator then
    redis.call('SET',key..':pre-operator',beforeRaw,'PX',ttl,'NX')
  end
end
`;
// All terminal outcomes update the cohort once, including missing actual replies.
const finish = `${adaptiveDecision}
-- Register tracked activities on send. Untracked activities enter this
-- cohort only on failure or cancellation. Successful ACKs are separate.
local function track(marker,denied)
  local raw=redis.call('GET',marker.cohort)
  local c=raw and cjson.decode(raw) or {sent=0,done=0,ok=0,failed=0,skipped=0,latencySum=0,allowanceSum=0,demand=0,window=marker.window,windowMs=marker.windowMs}
  if marker.capacitor then c.capacitor=true end
  c.sent=c.sent+1; c.allowanceSum=c.allowanceSum+marker.allowance; c.demand=c.demand+denied
  redis.call('SET',marker.cohort,cjson.encode(c),'PX',marker.ttl)
  redis.call('ZADD',marker.base..':cohorts',marker.window,marker.cohort)
  redis.call('PEXPIRE',marker.base..':cohorts',marker.ttl)
  if marker.generationKey then
    redis.call('HINCRBY',marker.generationKey,'sent',1)
    redis.call('HSETNX',marker.generationKey,'started',marker.started)
    redis.call('PEXPIRE',marker.generationKey,marker.signalTtl)
  end
end
local function finish(marker,key,outcome,latency)
  if marker.optional then track(marker,marker.denied) end
  local signalOutcome=outcome
  if outcome=='transport' or outcome=='application' then outcome='failed' end
  if marker.operator then
    local signals=marker.base..(marker.capacitor and ':capacitor-signals' or ':operator-signals')
    if signalOutcome=='transport' then redis.call('HINCRBY',signals,'http',1)
    elseif signalOutcome=='failed' then redis.call('HINCRBY',signals,'missing',1)
    elseif outcome=='ok' then
      redis.call('HINCRBY',signals,'confirmed',1)
      if marker.fuse and redis.call('HGET',marker.base..':fuse','trip')==marker.fuse then
        redis.call('HSET',marker.base..':fuse','reply',1)
      end
      local latest=tonumber(redis.call('HGET',signals,'latestReplyStarted') or '0')
      if marker.started>latest then redis.call('HSET',signals,'latestReplyStarted',marker.started) end
    end
    redis.call('PEXPIRE',signals,marker.ttl)
  end
  local raw=redis.call('GET',marker.cohort)
  if raw then
    local c=cjson.decode(raw); c.done=c.done+1
    if outcome=='ok' then
      c.ok=c.ok+1; c.latencySum=c.latencySum+latency
      if marker.guard then
        c.latencyBins=c.latencyBins or {}; local bin=tostring(math.max(1,math.min(128,math.ceil(latency/250))))
        c.latencyBins[bin]=(c.latencyBins[bin] or 0)+1
      end
    elseif outcome=='skipped' then c.skipped=c.skipped+1
    else c.failed=c.failed+1 end
    redis.call('SET',marker.cohort,cjson.encode(c),'PX',marker.ttl)
  end
  if marker.guard then
    local t=redis.call('TIME'); local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
    local sk=marker.base..':signal:'..math.floor(now/marker.windowMs)
    redis.call('HINCRBY',sk,outcome,1)
    if outcome=='ok' then
      redis.call('HINCRBYFLOAT',sk,'latencySum',latency)
      redis.call('HINCRBY',sk,'b'..math.max(1,math.min(128,math.ceil(latency/250))),1)
    end
    redis.call('PEXPIRE',sk,marker.windowMs*32)
  end
  if marker.generationKey then
    redis.call('HINCRBY',marker.generationKey,outcome,1)
    redis.call('PEXPIRE',marker.generationKey,marker.signalTtl)
  end
  if outcome=='failed' and marker.lossBackoff then
    local rawModel=redis.call('GET',marker.base..':model')
    if rawModel then
      local model=cjson.decode(rawModel)
      local p=model.errorProbe or {generation=0,lastLossGeneration=-1,changedWindow=-1,healthyWindows=0,messages=0,settling=0,retreats=0}
      if not model.equilibrium and not model.operator and marker.generation > p.lastLossGeneration then
        local target=math.max(model.minimumRate or 10,math.min(model.rate,marker.allowance*(1-marker.lossBackoff/100)))
        if target <= model.rate then
          local t=redis.call('TIME'); local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
          p.lastLossGeneration=marker.generation; p.generation=p.generation+1
          p.changedWindow=math.floor(now/marker.windowMs); p.settling=marker.settlingWindows; p.cooldownUntil=now+marker.windowMs
          p.boundaryRate=marker.allowance; p.lossWindow=marker.window; p.healthyWindows=0; p.messages=0; p.lastHealthyWindow=nil
          p.retreats=p.retreats+1; model.errorProbe=p; model.rate=target; model.operatingRate=math.min(model.operatingRate or target,target); model.reason='failed-reply-backoff'
          if model.guard then
            model.guard.lastCutAt=now; model.guard.holdUntil=now+math.max(6000,marker.windowMs*3)
            model.guard.warningWindows=0; model.guard.unusedWindows=0; model.guard.growthAllowed=false
          end
          if model.recovery then
            local r=model.recovery
            r.verifiedRate=math.min(r.verifiedRate,target); r.anchorRate=math.min(r.anchorRate,target)
            r.verifiedReplyMs=0
            r.invalidatedWindow=p.changedWindow; r.candidateWindows=0; r.healthyWindows=0; r.freshEvidenceReplies=0; r.lastEvidenceOk=0; r.mode='hold'
            r.drainRequired=true; r.drainHealthyWindows=0
          end
          recordDecision(marker.base..':model',cjson.decode(rawModel),model)
          redis.call('SET',marker.base..':model',cjson.encode(model),'PX',marker.ttl)
        end
      end
    end
  end
  if not marker.optional then
    redis.call('ZREM',marker.base..':pending',key)
    redis.call('HDEL',marker.correlation,marker.activity)
  end
  redis.call('DEL',key)
end
`;

// Wake one successor across replicas. Timed polling still covers a lost notification.
const wakeHead = `
local function wakeHead(queue,channel)
  if channel and channel~='' then
    local nextKey=redis.call('ZRANGE',queue,0,0)[1]
    if nextKey then redis.call('PUBLISH',channel,nextKey) end
  end
end
`;

export const reserveAdaptive = `${clock}${finish}${wakeHead}
          local channel=ARGV[14]=='1' and KEYS[6]..':wake' or nil
          local existing=redis.call('GET',KEYS[3])
          if existing then
            if ARGV[14]=='1' then return {0,cjson.decode(existing).fuse or ''} end
            return 0
          end
          -- Expiry can lower the allowance. Process it before reading the model,
          -- so this admission also respects the new generation and settling pause.
          for _,k in ipairs(redis.call('HVALS',KEYS[4])) do
            local value=redis.call('GET',k)
            if value then
              local m=cjson.decode(value)
              if now>=m.deadline then finish(m,k,m.ambiguous and 'skipped' or 'failed',0) end
            end
          end
          local raw=redis.call('GET',KEYS[1]); if not raw then raw=ARGV[1]; redis.call('SET',KEYS[1],raw,'PX',ARGV[5]) end
          local model=cjson.decode(raw)
          local outage=model.equilibrium and model.equilibrium.mode=='outage'
          -- Reconcile persisted models before issuing a permit. The floor is shared,
          -- not multiplied by workers, and does not add burst tokens.
          local incoming=cjson.decode(ARGV[1])
          local minimum=incoming.minimumRate or 10
          -- An older worker cache cannot undo an already applied newer revision.
          if (model.settingsRevision or 0)>(incoming.settingsRevision or 0) and model.tuning then
            if model.operator and (not model.tuning.enabled or (model.tuning.controller or 'operator')~=(incoming.tuning.controller or 'operator')) then return -2 end
            minimum=model.tuning.minimumRate
            ARGV[4]=tostring(model.tuning.replyTimeoutMs)
            ARGV[7]=tostring(model.tuning.maxPending)
            if not model.tuning.enabled then
              redis.call('ZREM',KEYS[7],KEYS[3]); redis.call('ZREM',KEYS[8],KEYS[3]); return 0
            end
          end
          if model.minimumRate~=minimum or model.rate<minimum then
            local previous=raw
            model.minimumRate=minimum; model.rate=math.max(minimum,model.rate)
            raw=cjson.encode(model)
            recordDecision(KEYS[1],previous,raw)
            redis.call('SET',KEYS[1],raw,'PX',ARGV[5])
          end
          redis.call('ZADD',KEYS[6],now,ARGV[2]); redis.call('PEXPIRE',KEYS[6],ARGV[5])
          -- FIFO permits across replicas. Queue entries contain only request keys,
          -- not delivery payloads; Kafka still owns durable delivery and ordering.
          local admission=KEYS[7]; local leases=KEYS[8]
          local expired=redis.call('ZRANGEBYSCORE',leases,'-inf',now,'LIMIT',0,128)
          for _,key in ipairs(expired) do
            redis.call('ZREM',admission,key); redis.call('ZREM',leases,key)
          end
          if #expired>0 then wakeHead(admission,channel) end
          local deadline=tonumber(ARGV[11]); local lease=now+tonumber(ARGV[12])
          if deadline>0 then
            if now>=deadline then
              redis.call('ZREM',admission,KEYS[3]); redis.call('ZREM',leases,KEYS[3]); return 100
            end
            lease=math.min(lease,deadline)
          end
          local queued=redis.call('ZSCORE',admission,KEYS[3])
          if not queued then
            if redis.call('ZCARD',admission)>=tonumber(ARGV[7]) then return outage and -1 or 100 end
            local ticket=redis.call('HINCRBY',KEYS[2],'admissionSequence',1)
            redis.call('ZADD',admission,ticket,KEYS[3])
          end
          redis.call('ZADD',leases,lease,KEYS[3])
          redis.call('PEXPIRE',admission,tonumber(ARGV[12])*2)
          redis.call('PEXPIRE',leases,tonumber(ARGV[12])*2)
          redis.call('PEXPIRE',KEYS[2],ARGV[5])
          local head=redis.call('ZRANGE',admission,0,0)[1]
          local headLease=head and tonumber(redis.call('ZSCORE',leases,head))
          if head and (not headLease or headLease<=now) then
            redis.call('ZREM',admission,head); redis.call('ZREM',leases,head); wakeHead(admission,channel); return 1
          end
          if not model.equilibrium and not model.operator and model.errorProbe and model.errorProbe.cooldownUntil and now<model.errorProbe.cooldownUntil then
            return math.max(1,math.ceil(model.errorProbe.cooldownUntil-now))
          end
          if redis.call('ZCARD',ARGV[2]..':pending') >= tonumber(ARGV[7]) then return outage and -1 or 100 end
          local stamp=tonumber(redis.call('HGET',KEYS[2],'stamp') or now)
          -- Carry fractional time lost to millisecond rounding and wake-up jitter
          -- only under contention. Bound credit to 5 ms and a quarter permit.
          -- A fresh arrival cannot bank idle time or spend a second permit at once.
          local credit=channel and (queued or head~=KEYS[3]) and math.min(0.25,model.rate*0.005) or 0
          local tokens=math.min(1+credit,tonumber(redis.call('HGET',KEYS[2],'tokens') or '1')+math.max(0,now-stamp)*model.rate/1000)
          -- Reprice the interval since the last permit at the shared floor. No
          -- pre-trip credit or worker-local reservation can bypass this check.
          local fuse=ARGV[14]=='1' and redis.call('HGET',ARGV[2]..':fuse','trip') or nil
          if fuse then
            model.rate=minimum
            local last=tonumber(redis.call('HGET',KEYS[2],'lastPermit') or '0')
            tokens=math.max(0,math.min(1,(now-last)*minimum/1000))
          end
          local rank=redis.call('ZRANK',admission,KEYS[3])
          if rank>0 or tokens<1 then
            if outage then
              redis.call('ZREM',admission,KEYS[3]); redis.call('ZREM',leases,KEYS[3])
              return -1
            end
            redis.call('HSET',KEYS[2],'stamp',now,'tokens',tokens)
            redis.call('HINCRBY',KEYS[2],'denied',1); redis.call('PEXPIRE',KEYS[2],ARGV[5])
            return math.max(1,math.min(250,math.ceil((rank+1-tokens)*1000/model.rate)))
          end
          redis.call('ZREM',admission,KEYS[3]); redis.call('ZREM',leases,KEYS[3])
          wakeHead(admission,channel)
          local denied=tonumber(redis.call('HGET',KEYS[2],'denied') or '0')
          redis.call('HSET',KEYS[2],'stamp',now,'tokens',tokens-1,'denied',0,'lastPermit',now); redis.call('PEXPIRE',KEYS[2],ARGV[5])
          local epoch=math.floor(now/tonumber(ARGV[3])); local cohort=ARGV[2]..':cohort:'..epoch
          local optional=ARGV[15]=='optional'
          if ARGV[13]=='true' then
            redis.call('HSETNX',KEYS[2],'ageHistoryStartedAt',now)
            local sk=ARGV[2]..':signal:'..epoch
            redis.call('HINCRBY',sk,'sent',1); redis.call('HINCRBY',sk,'demand',denied)
            if not optional then redis.call('HINCRBY',sk,'a'..math.floor((now-epoch*tonumber(ARGV[3]))/250),1) end
            redis.call('PEXPIRE',sk,tonumber(ARGV[3])*32)
          end
          if channel then cohort=cohort..':capacitor' end
          local last=not optional and redis.call('XREVRANGE',KEYS[5],'+','-','COUNT',1) or {}
          local baseline=(#last>0) and last[1][1] or '0-0'
          local others=optional and {} or redis.call('HVALS',KEYS[4]); local ambiguous=false
          for _,k in ipairs(others) do
            local value=redis.call('GET',k)
            if value then
              local m=cjson.decode(value)
              if now>m.deadline then finish(m,k,m.ambiguous and 'skipped' or 'failed',0)
              else m.ambiguous=true; ambiguous=true; redis.call('SET',k,cjson.encode(m),'PX',ARGV[5]) end
            end
          end
          local marker={base=ARGV[2],activity=ARGV[6],started=now,deadline=now+tonumber(ARGV[4]),baseline=baseline,cohort=cohort,correlation=KEYS[4],ttl=tonumber(ARGV[5]),ambiguous=ambiguous,retried=ARGV[8]=='true',window=epoch,allowance=model.rate,generation=model.errorProbe and model.errorProbe.generation or 0,windowMs=tonumber(ARGV[3]),settlingWindows=tonumber(ARGV[10])}
          marker.operator=model.operator~=nil
          marker.fuse=fuse
          if channel then marker.capacitor=true end
          if marker.operator then redis.call('ZREM',ARGV[2]..':operator-queued',ARGV[6]) end
          marker.guard=ARGV[13]=='true'
          if marker.guard then
            marker.generationKey=ARGV[2]..':generation:'..marker.generation
            marker.signalTtl=math.max(tonumber(ARGV[3])*32,tonumber(ARGV[4])*2)
          end
          if tonumber(ARGV[9])>0 then marker.lossBackoff=tonumber(ARGV[9]) end
          if optional then
            -- Keep only delivery state until the POST result. No reply slot,
            -- conversation correlation, or uncompleted learning cohort.
            marker.optional=true; marker.denied=denied
            redis.call('SET',KEYS[3],cjson.encode(marker),'PX',math.max(deadline-now,tonumber(ARGV[4])))
          else
            track(marker,denied)
            redis.call('SET',KEYS[3],cjson.encode(marker),'PX',ARGV[5])
            redis.call('HSET',KEYS[4],ARGV[6],KEYS[3]); redis.call('PEXPIRE',KEYS[4],ARGV[5])
            redis.call('ZADD',ARGV[2]..':pending',marker.deadline,KEYS[3]); redis.call('PEXPIRE',ARGV[2]..':pending',ARGV[5])
          end
          if ARGV[14]=='1' then return {0,fuse or ''} end
          return 0`;

export const observeReply = `${clock}${finish}
          local key
          if ARGV[1]~='' then key=redis.call('HGET',KEYS[1],ARGV[1])
          else local all=redis.call('HVALS',KEYS[1]); if #all==1 then key=all[1] end end
          if not key then return 0 end
          local raw=redis.call('GET',key); if not raw then return 0 end
          local marker=cjson.decode(raw)
          local ms,sequence=string.match(ARGV[2],'^(%d+)%-(%d+)$')
          local oldMs,oldSequence=string.match(marker.baseline,'^(%d+)%-(%d+)$')
          if tonumber(ms)<tonumber(oldMs) or (tonumber(ms)==tonumber(oldMs) and tonumber(sequence)<=tonumber(oldSequence)) then return 0 end
          if tonumber(ms)<marker.started then return 0 end
          if tonumber(ms)>marker.deadline then finish(marker,key,'failed',0); return 0 end
          if marker.retried or (ARGV[1]=='' and marker.ambiguous) then finish(marker,key,'skipped',0); return 0 end
          finish(marker,key,'ok',math.max(0,tonumber(ms)-marker.started)); return 1`;

export const finishReply = `${finish}${wakeHead}
          local removed=redis.call('ZREM',KEYS[2],KEYS[1])
          redis.call('ZREM',KEYS[3],KEYS[1])
          if removed>0 then wakeHead(KEYS[2],ARGV[2]) end
          local raw=redis.call('GET',KEYS[1]); if not raw then return 0 end
          finish(cjson.decode(raw),KEYS[1],ARGV[1],0); return 1`;

export const scanConnections = `${clock}
              redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',now-tonumber(ARGV[1]))
              local count=redis.call('ZCARD',KEYS[1]); if count==0 then return {} end
              local first=tonumber(ARGV[2])%count
              return redis.call('ZRANGE',KEYS[1],first,first+63)`;

export const readCohort = `${clock}${finish}
                      local expired=redis.call('ZRANGEBYSCORE',KEYS[2],'-inf',now,'LIMIT',0,128)
                      for _,key in ipairs(expired) do
                        local raw=redis.call('GET',key)
                        if raw then local m=cjson.decode(raw); finish(m,key,m.ambiguous and 'skipped' or 'failed',0)
                        else redis.call('ZREM',KEYS[2],key) end
                      end
                      local model=redis.call('GET',KEYS[1]); if not model then return {} end
                      local count=redis.call('ZCARD',KEYS[3]); if count==0 then return {model} end
                      local first=0; local last=0
                      if ARGV[2]=='true' then
                        first=(redis.call('HINCRBY',KEYS[4],'cohortScan',64)-64)%count
                        last=math.min(count-1,first+63); redis.call('PEXPIRE',KEYS[4],ARGV[3])
                      end
                      local heads=redis.call('ZRANGE',KEYS[3],first,last)
                      for _,head in ipairs(heads) do
                        local raw=redis.call('GET',head)
                        if not raw then redis.call('ZREM',KEYS[3],head)
                        else
                          local c=cjson.decode(raw)
                          if c.window<math.floor(now/tonumber(ARGV[1])) and c.done==c.sent then
                            return {model,head,raw,tostring(math.floor(now/tonumber(ARGV[1])))}
                          end
                        end
                      end
                      return {model}`;

export const commitCohort = `${adaptiveDecision}${backupUpgrade}
                      if redis.call('GET',KEYS[1])~=ARGV[1] or redis.call('GET',KEYS[2])~=ARGV[2] then return 0 end
                      backupUpgrade(KEYS[1],ARGV[1],ARGV[3],ARGV[4])
                      recordDecision(KEYS[1],ARGV[1],ARGV[3])
                      redis.call('SET',KEYS[1],ARGV[3],'PX',ARGV[4]); redis.call('DEL',KEYS[2]); redis.call('ZREM',KEYS[3],KEYS[2]); return 1`;

export const readPressure = `${clock}
          local raw=redis.call('GET',KEYS[1]); if not raw then return {} end
          local model=cjson.decode(raw); local windowMs=tonumber(ARGV[1]); local epoch=math.floor(now/windowMs)
          if model.guard and model.guard.lastWindow>=epoch then return {} end
          local o={window=epoch,now=now,windowMs=windowMs,sent=0,ok=0,latestOk=0,demand=0,bins={}}
          local replyTimeout=tonumber(ARGV[2])
          local lastCut=model.guard and model.guard.lastCutAt or 0
          local ageHorizon=math.min(replyTimeout,now-lastCut)
          -- Disable age evidence when retained history cannot cover every pending
          -- request, or the configured bound is exceeded. Never compare a partial
          -- arrival population with the full pending population.
          local historyStarted=tonumber(redis.call('HGET',ARGV[3]..':budget','ageHistoryStartedAt'))
          local oldest=redis.call('ZRANGE',KEYS[2],0,0,'WITHSCORES')
          local covered=historyStarted and (#oldest==0 or tonumber(oldest[2])-replyTimeout>=historyStarted)
          local ageEvidence=covered and replyTimeout<=windowMs*30 and redis.call('ZCARD',KEYS[2])<=4096
          if ageEvidence then o.sentAges={}; o.pendingAges={}; o.allSentAges={}; o.allPendingAges={} end
          local history=ageEvidence and math.max(3,math.ceil(replyTimeout/windowMs)+1) or 3
          for offset=0,history do
            local pairs=redis.call('HGETALL',ARGV[3]..':signal:'..(epoch-offset))
            for i=1,#pairs,2 do
              local k=pairs[i]; local v=tonumber(pairs[i+1])
              if offset>=1 and offset<=3 then
                if k=='sent' or k=='ok' or k=='demand' then o[k]=o[k]+v
                elseif string.sub(k,1,1)=='b' then local bin=string.sub(k,2); o.bins[bin]=(o.bins[bin] or 0)+v end
              end
              if offset==1 and k=='ok' then o.latestOk=v end
              if ageEvidence and string.sub(k,1,1)=='a' then
                local age=now-((epoch-offset)*windowMs+tonumber(string.sub(k,2))*250)
                if age<=replyTimeout then
                  local bin=tostring(math.max(0,math.floor(age/250)))
                  o.allSentAges[bin]=(o.allSentAges[bin] or 0)+v
                  if age<=ageHorizon then o.sentAges[bin]=(o.sentAges[bin] or 0)+v end
                end
              end
            end
          end
          if ageEvidence then
            local pending=redis.call('ZRANGE',KEYS[2],0,4095,'WITHSCORES')
            for i=2,#pending,2 do
              local age=now+replyTimeout-tonumber(pending[i])
              if age>=0 and age<=replyTimeout then
                local bin=tostring(math.floor(age/250))
                o.allPendingAges[bin]=(o.allPendingAges[bin] or 0)+1
                if age<=ageHorizon then o.pendingAges[bin]=(o.pendingAges[bin] or 0)+1 end
              end
            end
          end
          local elapsed=now-epoch*windowMs
          if elapsed>=windowMs/4 then
            o.currentRps=tonumber(redis.call('HGET',ARGV[3]..':signal:'..epoch,'sent') or 0)*1000/elapsed
          else
            o.currentRps=tonumber(redis.call('HGET',ARGV[3]..':signal:'..(epoch-1),'sent') or 0)*1000/windowMs
          end
          o.waiting=redis.call('ZCARD',KEYS[3]); o.pending=redis.call('ZCARD',KEYS[2])
          o.agedPending=redis.call('ZCOUNT',KEYS[2],'('..(lastCut+tonumber(ARGV[2])),now+tonumber(ARGV[2])-tonumber(ARGV[4]))
          o.allAgedPending=redis.call('ZCOUNT',KEYS[2],'-inf',now+tonumber(ARGV[2])-tonumber(ARGV[4]))
          local generation=model.errorProbe and model.errorProbe.generation or 0
          local values=redis.call('HMGET',ARGV[3]..':generation:'..generation,'sent','ok','failed','skipped','started')
          o.generationSent=tonumber(values[1]) or 0; o.generationOk=tonumber(values[2]) or 0
          o.generationFailed=tonumber(values[3]) or 0; o.generationSkipped=tonumber(values[4]) or 0
          o.generationStartedAt=tonumber(values[5]) or 0
          return {raw,cjson.encode(o)}`;

export const commitModel = `${adaptiveDecision}${backupUpgrade}if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end
             -- A delayed tick cannot undo a new trip or a renewed ten-second window.
             if ARGV[4] then
               local f=redis.call('HMGET',ARGV[4],'trip','last','ack','reply')
               if (f[1] or '')~=ARGV[5] or (f[2] or '0')~=ARGV[6] then return 0 end
               if ARGV[7]=='1' or ARGV[7]=='ack' then
                 local t=redis.call('TIME')
                 local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
                 if not f[1] or not f[3] or now-tonumber(f[2])<10000 then return 0 end
                 if ARGV[7]=='ack' then
                   local tuning=cjson.decode(ARGV[2]).tuning
                   if not tuning or #(tuning.requiredReplyTypes or {})>0 or #(tuning.requiredReplyEvents or {})>0 then return 0 end
                 elseif not f[4] then return 0 end
               end
             end
             backupUpgrade(KEYS[1],ARGV[1],ARGV[2],ARGV[3])
             recordDecision(KEYS[1],ARGV[1],ARGV[2])
             redis.call('SET',KEYS[1],ARGV[2],'PX',ARGV[3])
             if ARGV[7]=='1' or ARGV[7]=='ack' then redis.call('DEL',ARGV[4]) end
             return 1`;

/** Read counters and Redis time atomically. The model CAS consumes counters once. */
export const readOperator = `${clock}
local raw=redis.call('GET',KEYS[1]); if not raw then return {} end
local base=ARGV[1]
redis.call('ZREMRANGEBYSCORE',base..':operator-demand','-inf',now-1000)
redis.call('ZREMRANGEBYSCORE',base..':operator-queued','-inf',now)
local tuning=cjson.decode(raw).tuning
local signalKey=base..((tuning and tuning.controller=='capacitor') and ':capacitor-signals' or ':operator-signals')
local v=redis.call('HMGET',signalKey,'http','missing','latestReplyStarted','confirmed','latestAckStarted','acked')
local f=redis.call('HMGET',base..':fuse','trip','last','ack','reply')
local fuseFailures=0
if tuning and tuning.controller=='capacitor' and tuning.capacitorFuseWindowSeconds and not f[1] then
  local cutoff=now-tuning.capacitorFuseWindowSeconds*1000
  fuseFailures=redis.call('ZCOUNT',base..':fuse:faults','('..cutoff,'+inf')
end
return {raw,cjson.encode({now=now,demand=redis.call('ZCARD',base..':operator-demand'),
waiting=redis.call('ZCARD',base..':operator-queued'),http=tonumber(v[1]) or 0,
missing=tonumber(v[2]) or 0,latestReplyStarted=tonumber(v[3]) or 0,confirmed=tonumber(v[4]) or 0,
latestAckStarted=tonumber(v[5]) or 0,acked=tonumber(v[6]) or 0,
fuseFailures=fuseFailures,trip=f[1] or nil,last=tonumber(f[2]),ack=f[3]=='1',reply=f[4]=='1'})}`;
