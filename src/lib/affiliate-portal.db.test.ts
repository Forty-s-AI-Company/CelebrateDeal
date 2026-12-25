import { randomUUID } from "node:crypto";
import { describe, expect, it, beforeEach, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { getDb } from "@/lib/db";
import { appendCommissionLedgerEntry } from "@/lib/affiliate-commission-accounting";
import { AffiliatePortalConflict, getAffiliatePortalStatement, setAffiliatePortalAccess, listAffiliatePortalAccess } from "@/lib/affiliate-portal";
import { createReservedPaymentTransaction } from "@/lib/inventory-reservations";
import { createCommerceOrderForCheckout, reconcileCommerceOrderPaymentTransition } from "@/lib/commerce-orders";
import { accrueMerchantAffiliatePlan, freezeMerchantAffiliateCheckout } from "@/lib/merchant-affiliate-policy-service";
import { buildCommissionDeduplicationKey } from "@/lib/affiliate-commission";
import { calculateMerchantAffiliatePlan } from "@/lib/affiliate-tier-policy";

// Synthetic secret: this file must not depend on a CSRF_SECRET from the developer's environment.
const SYNTHETIC_CSRF_SECRET = "synthetic-db-test-secret-longer-than-32-bytes";
vi.stubEnv("CSRF_SECRET", SYNTHETIC_CSRF_SECRET);
beforeEach(() => { vi.stubEnv("CSRF_SECRET", SYNTHETIC_CSRF_SECRET); });
const db=getDb();
async function fixture(){
 const suffix=randomUUID();const vendor=await db.vendor.create({data:{name:"Synthetic partner shop",slug:`partner-${suffix}`,email:`${suffix}@example.test`}});
 const user=await db.user.create({data:{email:`partner-${suffix}@example.test`,name:"Synthetic partner",passwordHash:"synthetic-only",memberships:{create:{vendorId:vendor.id,role:"partner",status:"active"}}},include:{memberships:true}});
 const affiliate=await db.affiliate.create({data:{vendorId:vendor.id,name:"Synthetic affiliate",code:`PARTNER-${suffix}`}});
 return {vendor,user,affiliate,member:user.memberships[0],manager:{vendorId:vendor.id,role:"owner"},input:{affiliateId:affiliate.id,vendorMemberId:user.memberships[0].id,active:true,expectedRevision:0}};
}
/** A team tenant (top -> upline -> downline). Team upline commission is
 * disabled (D-35): `order` goes through the real checkout freeze and accrual
 * and pays only the promoter. `historicOrder` re-creates an order paid before
 * D-35, when levels 1 and 2 also earned, so the portal's labels for those
 * remaining history rows stay covered. Its policy is stored as an old version. */
async function teamFixture(){
 const suffix=randomUUID();
 const vendor=await db.vendor.create({data:{name:"Synthetic team portal",slug:`team-portal-${suffix}`,email:`team-${suffix}@example.test`,enabledFeatureModules:["affiliate_program"]}});
 await db.user.create({data:{name:"Synthetic owner",email:`owner-${suffix}@example.test`,passwordHash:"synthetic-only",memberships:{create:{vendorId:vendor.id,role:"owner",status:"active"}}}});
 const team=await db.salesTeam.create({data:{vendorId:vendor.id,name:"Synthetic team",slug:suffix}});
 const product=await db.product.create({data:{vendorId:vendor.id,name:"Synthetic physical",slug:suffix,priceCents:1000,currency:"TWD",inventory:10,isActive:true,fulfillmentTypeConfirmed:true,commerceDomain:"merchant",fulfillmentType:"physical"}});
 const member=async(label:string)=>{
  const user=await db.user.create({data:{name:`Synthetic ${label}`,email:`${label}-${suffix}@example.test`,passwordHash:"synthetic-only",memberships:{create:{vendorId:vendor.id,role:"partner",status:"active"}}},include:{memberships:true}});
  const affiliate=await db.affiliate.create({data:{vendorId:vendor.id,name:`Synthetic ${label}`,code:`${label.toUpperCase()}-${suffix}`.slice(0,40),contactEmail:`${label}-${suffix}@example.test`}});
  const membership=await db.teamMembership.create({data:{vendorId:vendor.id,teamId:team.id,vendorMemberId:user.memberships[0]!.id,affiliateId:affiliate.id}});
  return {user,member:user.memberships[0]!,affiliate,membership};
 };
 const top=await member("top"),upline=await member("upline"),downline=await member("downline");
 await db.teamMembershipRelationship.create({data:{teamId:team.id,uplineMembershipId:top.membership.id,downlineMembershipId:upline.membership.id,effectiveAt:new Date("2026-01-01T00:00:00Z")}});
 await db.teamMembershipRelationship.create({data:{teamId:team.id,uplineMembershipId:upline.membership.id,downlineMembershipId:downline.membership.id,effectiveAt:new Date("2026-01-01T00:00:00Z")}});
 const legacyTerms={schemaVersion:1,currency:"TWD",maxTotalBps:10000,tiers:[{minQuantity:1,maxQuantity:null,rateBps:1000}],uplines:[{level:1,rateBps:300},{level:2,rateBps:100}],productOverrides:[]};
 const legacyPolicy=await db.merchantAffiliatePolicy.create({data:{vendorId:vendor.id,version:1,terms:legacyTerms}});
 await db.merchantAffiliatePolicyState.create({data:{vendorId:vendor.id,revision:1,activePolicyId:legacyPolicy.id}});
 type Person=typeof top;
 const paidOrder=async(promoter:Person,freeze:(tx:Prisma.TransactionClient,orderId:string,paymentId:string)=>Promise<unknown>)=>{
  const key=randomUUID();
  const payment=await createReservedPaymentTransaction({vendorId:vendor.id,productId:product.id,checkoutIdempotencyKey:key,
   transactionData:{vendorId:vendor.id,providerName:"demo",orderNumber:key,checkoutIdempotencyKey:key,grossAmountCents:1000,netAmountCents:1000,currency:"TWD",status:"pending",metadata:{productId:product.id,referralCode:promoter.affiliate.code}},
   createCommerceOrder:async(tx,created)=>{
    const commerceOrder=await createCommerceOrderForCheckout(tx,{vendorId:vendor.id,productId:product.id,orderNumber:key,checkoutIdempotencyKey:key,paymentTransactionId:created.id,totalAmountCents:1000,discountAmountCents:0,currency:"TWD",buyer:{name:"Synthetic buyer",email:"buyer@example.test",phone:"0912345678"},shipping:{recipientName:"Synthetic buyer",phone:"0912345678",countryCode:"TW",postalCode:"100",administrativeArea:"台北市",locality:"中正區",addressLine1:"合成測試路 1 號"}});
    await freeze(tx,commerceOrder.id,created.id);
   }});
  return payment;
 };
 /** Mirrors the pre-D-35 freeze and accrual: frozen upline recipients and a
  * paid plan of 10% / 3% / 1% on NT$10.00, written with the same records. */
 const historicOrder=async(promoter:Person,uplines:ReadonlyArray<readonly [number,Person]>,occurredAt:Date)=>{
  const chain=[[0,promoter] as const,...uplines].map(([level,person])=>({id:randomUUID(),affiliateId:person.affiliate.id,level,teamId:team.id,teamMembershipId:person.membership.id}));
  const payment=await paidOrder(promoter,(tx,orderId,paymentId)=>tx.merchantAffiliateCheckoutSnapshot.create({data:{vendorId:vendor.id,paymentTransactionId:paymentId,orderId,policyId:legacyPolicy.id,fixedRateBps:null,promoterAffiliateId:promoter.affiliate.id,currency:"TWD",grossAmountCents:1000,lines:[{productId:product.id,quantity:1,amountCents:1000}],recipientTerms:chain,recipients:{create:chain}}}));
  const rates=new Map([[0,1000],[1,300],[2,100]]);
  return db.$transaction(async tx=>{
   await tx.paymentTransaction.update({where:{id:payment.id},data:{status:"paid"}});
   await reconcileCommerceOrderPaymentTransition(tx,{vendorId:vendor.id,paymentTransactionId:payment.id,transition:"paid",eventIdentity:`paid:${payment.id}`,occurredAt});
   const checkout=await tx.merchantAffiliateCheckoutSnapshot.findFirstOrThrow({where:{vendorId:vendor.id,paymentTransactionId:payment.id}});
   const key={vendorId:vendor.id,affiliateId:promoter.affiliate.id};
   const counter=await tx.merchantAffiliateSalesCounter.upsert({where:{vendorId_affiliateId:key},create:{...key,quantity:BigInt(0)},update:{}});
   const base=calculateMerchantAffiliatePlan({terms:legacyTerms,recipients:chain.map(({affiliateId,level})=>({affiliateId,level})),lines:[{productId:product.id,quantity:1,amountCents:1000}],qualifiedQuantityBefore:counter.quantity,netReferenceAmountCents:1000});
   const recipients=base.recipients.map(recipient=>({...recipient,amountCents:rates.get(recipient.level)!/10,effectiveRateBps:rates.get(recipient.level)!,checkoutRecipientId:chain.find(item=>item.level===recipient.level)!.id}));
   const plan={...base,recipients,commissionAmountCents:recipients.reduce((sum,recipient)=>sum+recipient.amountCents,0)};
   await tx.merchantAffiliateSalesCounter.update({where:{vendorId_affiliateId:key},data:{quantity:BigInt(plan.qualifiedQuantityAfter)}});
   const calculation=await tx.merchantAffiliateCalculation.create({data:{vendorId:vendor.id,checkoutId:checkout.id,qualifiedQuantityBefore:BigInt(plan.qualifiedQuantityBefore),qualifiedQuantityAfter:BigInt(plan.qualifiedQuantityAfter),plan}});
   const rows=[];
   for(const recipient of recipients){
    const row=await tx.affiliateCommission.create({data:{vendorId:vendor.id,affiliateId:recipient.affiliateId,sourceType:"webhook",sourceId:payment.id,deduplicationKey:buildCommissionDeduplicationKey({affiliateId:recipient.affiliateId,sourceType:"webhook",sourceId:payment.id}),referralCode:promoter.affiliate.code,orderNumber:payment.orderNumber,monthKey:occurredAt.toISOString().slice(0,7),orderAmountCents:1000,commissionBaseAmountCents:1000,netReferenceAmountCents:1000,commissionRateBps:recipient.effectiveRateBps,commissionAmountCents:recipient.amountCents,merchantCheckoutId:checkout.id,merchantCalculationId:calculation.id,merchantRecipientId:recipient.checkoutRecipientId,merchantLevel:recipient.level,status:"pending",attributedAt:occurredAt}});
    await appendCommissionLedgerEntry(tx,{vendorId:vendor.id,affiliateCommissionId:row.id,entryType:"accrual",providerName:"demo",eventIdentity:`paid:${payment.id}`,amountCents:row.commissionAmountCents,occurredAt});
    rows.push(row);
   }
   return rows;
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
 };
 const order=async(affiliate:{id:string;code:string},occurredAt:Date)=>{
  const key=randomUUID();
  const payment=await createReservedPaymentTransaction({vendorId:vendor.id,productId:product.id,checkoutIdempotencyKey:key,
   transactionData:{vendorId:vendor.id,providerName:"demo",orderNumber:key,checkoutIdempotencyKey:key,grossAmountCents:1000,netAmountCents:1000,currency:"TWD",status:"pending",metadata:{productId:product.id,referralCode:affiliate.code}},
   createCommerceOrder:async(tx,created)=>{
    const commerceOrder=await createCommerceOrderForCheckout(tx,{vendorId:vendor.id,productId:product.id,orderNumber:key,checkoutIdempotencyKey:key,paymentTransactionId:created.id,totalAmountCents:1000,discountAmountCents:0,currency:"TWD",buyer:{name:"Synthetic buyer",email:"buyer@example.test",phone:"0912345678"},shipping:{recipientName:"Synthetic buyer",phone:"0912345678",countryCode:"TW",postalCode:"100",administrativeArea:"台北市",locality:"中正區",addressLine1:"合成測試路 1 號"}});
    await freezeMerchantAffiliateCheckout(tx,{vendorId:vendor.id,orderId:commerceOrder.id,transactionId:created.id,affiliateId:affiliate.id,referralCode:affiliate.code});
   }});
  const result=await db.$transaction(async tx=>{
   await tx.paymentTransaction.update({where:{id:payment.id},data:{status:"paid"}});
   await reconcileCommerceOrderPaymentTransition(tx,{vendorId:vendor.id,paymentTransactionId:payment.id,transition:"paid",eventIdentity:`paid:${payment.id}`,occurredAt});
   return accrueMerchantAffiliatePlan(tx,{vendorId:vendor.id,transactionId:payment.id,providerName:"demo",occurredAt});
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
  return result!.commissions;
 };
 return {vendor,top,upline,downline,order,historicOrder,manager:{vendorId:vendor.id,role:"owner"}};
}
// Immutable ledger fixtures remain intact until the owned disposable database
// is destroyed by the runner; never disable append-only triggers for cleanup.

describe("affiliate portal disposable boundaries",()=>{
 it("denies foreign users, tenants, members and non-manager permission grants",async()=>{
  const f=await fixture(),other=await fixture();
  expect(await setAffiliatePortalAccess(db,{...f.manager,role:"partner"},f.input)).toBeNull();
  expect(await setAffiliatePortalAccess(db,f.manager,{...f.input,vendorMemberId:other.member.id})).toBeNull();
  expect(await setAffiliatePortalAccess(db,other.manager,f.input)).toBeNull();
  expect(await setAffiliatePortalAccess(db,f.manager,f.input)).toEqual({revision:1});
  expect(await getAffiliatePortalStatement(db,{userId:other.user.id},f.vendor.id,f.affiliate.id)).toBeNull();
  expect(await getAffiliatePortalStatement(db,{userId:f.user.id},other.vendor.id,f.affiliate.id)).toBeNull();
  expect(await getAffiliatePortalStatement(db,{userId:f.user.id},f.vendor.id,f.affiliate.id)).toMatchObject({balanceCents:0,requiresReconciliation:false});
 });
 it("enforces composite access foreign keys even for direct inserts",async()=>{
  const f=await fixture(),other=await fixture();
  await expect(db.affiliatePortalAccess.create({data:{vendorId:f.vendor.id,affiliateId:f.affiliate.id,vendorMemberId:other.member.id}})).rejects.toMatchObject({code:"P2003"});
 });
 it("allows one concurrent initial grant and rejects stale reactivation after revoke",async()=>{
  const f=await fixture();const results=await Promise.allSettled(Array.from({length:4},()=>setAffiliatePortalAccess(db,f.manager,f.input)));
  expect(results.filter(result=>result.status==="fulfilled")).toHaveLength(1);
  for(const result of results) if(result.status==="rejected") expect(result.reason instanceof AffiliatePortalConflict || (result.reason instanceof Prisma.PrismaClientKnownRequestError && ["P2002","P2034"].includes(result.reason.code))).toBe(true);
  expect(await db.affiliatePortalAccess.count({where:{vendorId:f.vendor.id}})).toBe(1);
  await setAffiliatePortalAccess(db,f.manager,{...f.input,expectedRevision:1,active:false});
  await expect(setAffiliatePortalAccess(db,f.manager,{...f.input,expectedRevision:1})).rejects.toBeInstanceOf(AffiliatePortalConflict);
  expect(await getAffiliatePortalStatement(db,{userId:f.user.id},f.vendor.id,f.affiliate.id)).toBeNull();
 });
 it("uses ledger net after idempotent refund instead of historical gross amount",async()=>{
  const f=await fixture();await setAffiliatePortalAccess(db,f.manager,f.input);
  const commission=await db.affiliateCommission.create({data:{vendorId:f.vendor.id,affiliateId:f.affiliate.id,monthKey:"2026-10",deduplicationKey:randomUUID(),orderAmountCents:10000,commissionBaseAmountCents:10000,commissionRateBps:1000,netReferenceAmountCents:9000,commissionAmountCents:1000}});
  expect(await getAffiliatePortalStatement(db,{userId:f.user.id},f.vendor.id,f.affiliate.id)).toMatchObject({balanceCents:null,requiresReconciliation:true});
  const base={vendorId:f.vendor.id,affiliateCommissionId:commission.id,providerName:"synthetic",eventIdentity:randomUUID(),occurredAt:new Date()};
  await db.$transaction(tx=>appendCommissionLedgerEntry(tx,{...base,entryType:"opening_balance",amountCents:1000}));
  const refund={...base,eventIdentity:randomUUID(),entryType:"refund" as const,amountCents:-400};
  await db.$transaction(tx=>appendCommissionLedgerEntry(tx,refund));await db.$transaction(tx=>appendCommissionLedgerEntry(tx,refund));
  const statement=await getAffiliatePortalStatement(db,{userId:f.user.id},f.vendor.id,f.affiliate.id);
  expect(statement).toMatchObject({balanceCents:600,requiresReconciliation:false});expect(statement!.commissions[0].balanceCents).toBe(600);
  expect((await db.affiliateCommission.findUniqueOrThrow({where:{id:commission.id}})).commissionAmountCents).toBe(1000);
 });
 it("names the month a commission was earned in when a later month pays it (A20-04 n-3)",async()=>{
  const f=await fixture();await setAffiliatePortalAccess(db,f.manager,f.input);
  const book=async(monthKey:string,occurredAt:Date)=>{
   const commission=await db.affiliateCommission.create({data:{vendorId:f.vendor.id,affiliateId:f.affiliate.id,monthKey,deduplicationKey:randomUUID(),orderAmountCents:1000,commissionBaseAmountCents:1000,commissionRateBps:1000,commissionAmountCents:100,attributedAt:occurredAt}});
   await db.$transaction(tx=>appendCommissionLedgerEntry(tx,{vendorId:f.vendor.id,affiliateCommissionId:commission.id,entryType:"accrual",providerName:"synthetic",eventIdentity:randomUUID(),amountCents:100,occurredAt}));
  };
  await book("2026-10",new Date("2026-08-31T23:59:59.000Z"));await book("2026-08",new Date("2026-08-01T00:00:00.000Z"));
  const statement=await getAffiliatePortalStatement(db,{userId:f.user.id},f.vendor.id,f.affiliate.id);
  expect(statement!.commissions.map(({monthKey,earnedMonthKey})=>({monthKey,earnedMonthKey}))).toEqual([{monthKey:"2026-10",earnedMonthKey:"2026-08"},{monthKey:"2026-08",earnedMonthKey:"2026-08"}]);
 });
 it("revokes portal reads when membership, affiliate or user becomes inactive",async()=>{
  const f=await fixture();await setAffiliatePortalAccess(db,f.manager,f.input);
  await db.vendorMember.update({where:{id:f.member.id},data:{status:"inactive"}});
  expect(await getAffiliatePortalStatement(db,{userId:f.user.id},f.vendor.id,f.affiliate.id)).toBeNull();
  await db.vendorMember.update({where:{id:f.member.id},data:{status:"active"}});await db.affiliate.update({where:{id:f.affiliate.id},data:{isActive:false}});
  expect(await getAffiliatePortalStatement(db,{userId:f.user.id},f.vendor.id,f.affiliate.id)).toBeNull();
  await db.affiliate.update({where:{id:f.affiliate.id},data:{isActive:true}});await db.user.update({where:{id:f.user.id},data:{status:"inactive"}});
  expect(await getAffiliatePortalStatement(db,{userId:f.user.id},f.vendor.id,f.affiliate.id)).toBeNull();
  await db.vendorMember.update({where:{id:f.member.id},data:{status:"inactive"}});
  await db.affiliate.update({where:{id:f.affiliate.id},data:{isActive:false}});
  await setAffiliatePortalAccess(db,f.manager,{...f.input,active:false,expectedRevision:1});
  await db.vendorMember.update({where:{id:f.member.id},data:{status:"active"}});
  await db.affiliate.update({where:{id:f.affiliate.id},data:{isActive:true}});
  await db.user.update({where:{id:f.user.id},data:{status:"active"}});
  expect(await getAffiliatePortalStatement(db,{userId:f.user.id},f.vendor.id,f.affiliate.id)).toBeNull();
  expect(await listAffiliatePortalAccess(db,{userId:f.user.id})).toMatchObject({entries:[]});
 });
 it("paginates grants and statements without accepting foreign cursors",async()=>{
  const f=await fixture(),other=await fixture();await setAffiliatePortalAccess(db,f.manager,f.input);await setAffiliatePortalAccess(db,other.manager,other.input);
  for(let index=0;index<21;index++){
   const affiliate=await db.affiliate.create({data:{vendorId:f.vendor.id,name:`Synthetic paged ${index}`,code:randomUUID()}});
   await setAffiliatePortalAccess(db,f.manager,{...f.input,affiliateId:affiliate.id});
  }
  const first=await listAffiliatePortalAccess(db,{userId:f.user.id});expect(first!.entries).toHaveLength(20);
  const next=await listAffiliatePortalAccess(db,{userId:f.user.id},first!.nextCursor!);expect(next!.entries).toHaveLength(2);
  expect(new Set([...first!.entries,...next!.entries].map(item=>item.affiliateId)).size).toBe(22);
  expect(await listAffiliatePortalAccess(db,{userId:other.user.id},first!.nextCursor!)).toBeNull();
  for(let index=0;index<22;index++)await db.affiliateCommission.create({data:{vendorId:f.vendor.id,affiliateId:f.affiliate.id,monthKey:"2026-10",deduplicationKey:randomUUID()}});
  const statement=await getAffiliatePortalStatement(db,{userId:f.user.id},f.vendor.id,f.affiliate.id);expect(statement!.commissions).toHaveLength(20);
  const second=await getAffiliatePortalStatement(db,{userId:f.user.id},f.vendor.id,f.affiliate.id,statement!.nextCursor!);expect(second!.commissions).toHaveLength(2);
  expect(await getAffiliatePortalStatement(db,{userId:other.user.id},other.vendor.id,other.affiliate.id,statement!.nextCursor!)).toBeNull();
 });

 it("labels each statement row's source and never returns another affiliate's or tenant's commissions",async()=>{
  const t=await teamFixture(),other=await fixture();
  await setAffiliatePortalAccess(db,t.manager,{affiliateId:t.upline.affiliate.id,vendorMemberId:t.upline.member.id,active:true,expectedRevision:0});
  await setAffiliatePortalAccess(db,t.manager,{affiliateId:t.top.affiliate.id,vendorMemberId:t.top.member.id,active:true,expectedRevision:0});
  // History paid before D-35. The upline's own sale: level 0 for the upline,
  // level 1 for the top upline.
  const own=await t.historicOrder(t.upline,[[1,t.top]],new Date("2026-10-05T00:00:00Z"));
  expect(own.map(row=>[row.merchantLevel,row.affiliateId])).toEqual([[0,t.upline.affiliate.id],[1,t.top.affiliate.id]]);
  // The downline's sale: level 0 downline, level 1 upline, level 2 top upline;
  // every row freezes the code the order was closed with.
  const team=await t.historicOrder(t.downline,[[1,t.upline],[2,t.top]],new Date("2026-10-06T00:00:00Z"));
  expect(team.map(row=>[row.merchantLevel,row.affiliateId,row.referralCode])).toEqual([[0,t.downline.affiliate.id,t.downline.affiliate.code],[1,t.upline.affiliate.id,t.downline.affiliate.code],[2,t.top.affiliate.id,t.downline.affiliate.code]]);
  // A new order after D-35 pays only the downline; no upline row is added.
  const fresh=await t.order(t.downline.affiliate,new Date("2026-10-07T00:00:00Z"));
  expect(fresh.map(row=>[row.merchantLevel,row.affiliateId,row.commissionAmountCents])).toEqual([[0,t.downline.affiliate.id,100]]);
  // A legacy flat commission predates merchant levels and stays null.
  const legacy=await db.affiliateCommission.create({data:{vendorId:t.vendor.id,affiliateId:t.upline.affiliate.id,monthKey:"2026-09",deduplicationKey:randomUUID(),referralCode:t.upline.affiliate.code,attributedAt:new Date("2026-09-01T00:00:00Z")}});
  expect(legacy.merchantLevel).toBeNull();
  // Foreign-tenant and same-tenant other-affiliate rows must stay hidden.
  const foreign=await db.affiliateCommission.create({data:{vendorId:other.vendor.id,affiliateId:other.affiliate.id,monthKey:"2026-10",deduplicationKey:randomUUID(),referralCode:other.affiliate.code}});
  const downlineDirect=team.find(row=>row.merchantLevel===0)!;
  const uplineLevel1=team.find(row=>row.merchantLevel===1)!;
  const topLevel2=team.find(row=>row.merchantLevel===2)!;
  const topLevel1=own.find(row=>row.merchantLevel===1)!;

  const statement=await getAffiliatePortalStatement(db,{userId:t.upline.user.id},t.vendor.id,t.upline.affiliate.id);
  expect(statement).not.toBeNull();
  const sources=new Map(statement!.commissions.map(row=>[row.id,row.source]));
  expect(statement!.commissions).toHaveLength(3);
  expect(sources.get(own.find(row=>row.merchantLevel===0)!.id)).toEqual({kind:"direct"});
  expect(sources.get(uplineLevel1.id)).toEqual({kind:"upline",level:1,referralCode:t.downline.affiliate.code});
  expect(sources.get(legacy.id)).toEqual({kind:"direct"});
  expect(sources.has(downlineDirect.id)).toBe(false);
  expect(sources.has(foreign.id)).toBe(false);
  expect(sources.has(topLevel2.id)).toBe(false);
  // The top upline sees the level-1 code from its direct downline's own sale,
  // but only the level for the level-2 row (the bottom promoter's code is
  // dropped in the data layer, not merely hidden by the page).
  const topStatement=await getAffiliatePortalStatement(db,{userId:t.top.user.id},t.vendor.id,t.top.affiliate.id);
  expect(topStatement!.commissions).toHaveLength(2);
  const topSources=new Map(topStatement!.commissions.map(row=>[row.id,row.source]));
  expect(topSources.get(topLevel1.id)).toEqual({kind:"upline",level:1,referralCode:t.upline.affiliate.code});
  expect(topSources.get(topLevel2.id)).toEqual({kind:"upline",level:2,referralCode:null});
  expect(JSON.stringify(topStatement)).not.toContain(t.downline.affiliate.code);
  // Rows expose only the source summary, not raw snapshot or order fields.
  for(const row of statement!.commissions){
   expect(Object.keys(row).sort()).toEqual(["attributedAt","balanceCents","earnedMonthKey","id","monthKey","source","status"]);
  }
  // The same-tenant downline and a foreign user still cannot read the upline's rows.
  expect(await getAffiliatePortalStatement(db,{userId:t.downline.user.id},t.vendor.id,t.upline.affiliate.id)).toBeNull();
  expect(await getAffiliatePortalStatement(db,{userId:other.user.id},t.vendor.id,t.upline.affiliate.id)).toBeNull();
  expect(await getAffiliatePortalStatement(db,{userId:t.upline.user.id},other.vendor.id,t.upline.affiliate.id)).toBeNull();
 });

});
