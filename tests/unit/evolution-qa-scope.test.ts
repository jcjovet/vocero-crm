import { describe, expect, it } from "vitest";
import { hasEvolutionQaScope, matchesEvolutionQaScope, readEvolutionQaScope } from "../../src/server/evolution/qa-scope";

const env = { EVOLUTION_AI_QA_ORG_ID: "org_qa", EVOLUTION_AI_QA_CONVERSATION_ID: "cv_qa",
  EVOLUTION_AI_QA_CONTACT_ID: "ct_qa", EVOLUTION_AI_QA_RECIPIENT: "520000000000" };
const target = { conversation: { id:"cv_qa", organizationId:"org_qa", contactId:"ct_qa",
  channel:"whatsapp", isTest:false, aiEnabled:true, handoffAt:null },
  contact:{id:"ct_qa", organizationId:"org_qa", channel:"whatsapp"}, recipient:"520000000000" };
describe("6.6.5 scope", () => {
  it("denies incomplete or malformed scope", () => {
    expect(readEvolutionQaScope({})).toBeNull();
    expect(readEvolutionQaScope({...env, EVOLUTION_AI_QA_RECIPIENT:"+520000000000"})).toBeNull();
    expect(readEvolutionQaScope({...env, EVOLUTION_AI_QA_CONTACT_ID:"*"})).toBeNull();
    expect(hasEvolutionQaScope({EVOLUTION_AI_QA_ONLY:"on"})).toBe(true);
  });
  it("requires each exact criterion and active conversation",()=>{
    const scope=readEvolutionQaScope(env);
    expect(matchesEvolutionQaScope(scope,target)).toBe(true);
    for (const patch of [{id:"other"}, {organizationId:"other"}, {contactId:"other"}, {channel:"instagram"},
        {isTest:true}, {aiEnabled:false}, {handoffAt:new Date()}]) {
      expect(matchesEvolutionQaScope(scope,{...target,conversation:{...target.conversation,...patch}})).toBe(false);
    }
    for (const patch of [{id:"other"},{organizationId:"other"},{channel:"instagram"}])
      expect(matchesEvolutionQaScope(scope,{...target,contact:{...target.contact,...patch}})).toBe(false);
    expect(matchesEvolutionQaScope(scope,{...target,recipient:"520000000001"})).toBe(false);
    expect(matchesEvolutionQaScope(null,target)).toBe(false);
  });
});
