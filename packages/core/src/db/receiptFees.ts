import type pg from "pg";

/** Additive REL-019 receipt evidence and fee-cap reconciliation. Reapplied after legacy functions. */
export async function migrateReceiptFees(client: pg.PoolClient): Promise<void> {
  await client.query(`
    create table if not exists receipt_fee_poll (
      intent_id text primary key references risk_authorization(intent_id),
      claim_token text, leased_until timestamptz, next_poll_at timestamptz not null default now(),
      last_state text, last_reason text, checked_at timestamptz
    );
    alter table receipt_fee_poll add column if not exists allocation_usd numeric;
    create table if not exists receipt_fee_revision (
      id bigserial primary key, intent_id text not null, signature text not null,
      wallet text not null, tx_hash text not null, outcome text not null,
      fee_lamports numeric not null check (fee_lamports >= 0 and fee_lamports = trunc(fee_lamports)),
      slot bigint not null, provider text not null, evidence_hash text not null,
      observed_at timestamptz not null default clock_timestamp(),
      unique(signature, evidence_hash)
    );
    alter table receipt_fee_revision add column if not exists payer_debit_lamports numeric;
    create table if not exists modeled_entry_fee (
      intent_id text primary key references risk_authorization(intent_id),
      fee_lamports numeric not null check (fee_lamports >= 0 and fee_lamports = trunc(fee_lamports)),
      quote_id text not null, provider text not null, recorded_at timestamptz not null default now()
    );
    create table if not exists entry_cash_settlement (
      intent_id text primary key, reference_id text not null, native_spend_lamports numeric not null,
      allocation_usd numeric not null, principal_usd numeric not null, fee_usd numeric not null,
      debit_usd numeric not null, released_usd numeric not null,
      fee_source text not null, quantity_kind text not null, updated_at timestamptz not null default now()
    );
    alter table cash_entry add column if not exists valuation_reference_id text;
    alter table cash_entry add column if not exists valuation_asset text;
    -- Old receipt application copied raw lamports into kind='fee'. Preserve those native
    -- numbers and their provenance, but remove them from the dollar fee category.
    update cash_entry c set kind='native_fee', valuation_asset='SOL-lamports'
    from execution_receipt r where c.chain_event_id=r.chain_event_id and c.intent_id=r.intent_id
      and c.kind='fee' and c.quantity_kind='confirmed' and c.valuation_asset is null
      and c.note='quantity=confirmed' and c.amount=r.fee;
  `);
  await client.query(`
    create or replace function claim_receipt_fees(p_limit integer)
    returns table(intent_id text, signature text, wallet text, tx_hash text, claim_token text)
    language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
    begin
      if session_user <> 'fomo_receipt' or p_limit < 1 or p_limit > 10 then
        raise exception 'receipt collector required' using errcode = '42501';
      end if;
      -- Test-signed simulated entries are never on-chain receipts. Only durable submitted work
      -- can be polled. A missing RPC result remains unknown and retains exposure.
      insert into receipt_fee_poll(intent_id,allocation_usd)
      select a.intent_id,r.amount from risk_authorization a
      left join risk_reservation r on r.id=a.intent_id
      where a.signature is not null and a.consumed_at is not null
        and exists (select 1 from execution_checkpoint k where k.intent_id = a.intent_id
                    and k.stage in ('submitted','ambiguous') and k.chain_event_id = a.signature)
        and not exists (select 1 from simulated_quote q where q.intent_id = a.intent_id)
      on conflict do nothing;
      return query
      with candidates as (
        select p.intent_id from receipt_fee_poll p
        where p.next_poll_at <= clock_timestamp()
          and (p.leased_until is null or p.leased_until <= clock_timestamp())
        order by p.next_poll_at, p.intent_id for update skip locked limit p_limit
      ), claimed as (
        update receipt_fee_poll p set claim_token = gen_random_uuid()::text,
          leased_until = clock_timestamp() + interval '120 seconds'
        from candidates c where p.intent_id = c.intent_id
        returning p.intent_id, p.claim_token
      ) select a.intent_id, a.signature, a.wallet, a.tx_hash, c.claim_token
        from claimed c join risk_authorization a on a.intent_id = c.intent_id;
    end $$;
  `);
  await client.query(`
    create or replace function reconcile_entry_cash(p_intent text) returns boolean
    language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
    declare
      auth risk_authorization%rowtype; ref reference_quote%rowtype;
      rec risk_reservation%rowtype; prior entry_cash_settlement%rowtype;
      native_fee numeric; fee_source text; qkind text; principal numeric; fee_usd numeric;
      total numeric; allocation numeric; fee_event text; cost_event text; receipt_outcome text;
      payer_debit numeric;
    begin
      -- Serialize corrections against both duplicate receipts and a simultaneous position close.
      select * into auth from risk_authorization where intent_id = p_intent for update;
      if not found or auth.signature is null or auth.entry_deadline is null then return false; end if;
      select * into rec from risk_reservation where id = p_intent for update;
      select * into prior from entry_cash_settlement where intent_id = p_intent;
      select * into ref from reference_quote where id = auth.reference_quote_id;
      if not found or ref.kind <> 'reference'
         or ref.input_mint <> 'So11111111111111111111111111111111111111112'
         or ref.output_mint <> 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
         or ref.in_amount <> '1000000000' then return false; end if;
      if exists (select 1 from simulated_quote where intent_id = p_intent) then
        -- A modeled fee never becomes a confirmed receipt. Both retain their native units.
        select m.fee_lamports, 'modeled:' || m.quote_id into native_fee, fee_source
          from modeled_entry_fee m where m.intent_id = p_intent;
        qkind := 'simulated';
        if rec.purpose = 'entry' then perform book_simulated_holding(p_intent);
          select * into rec from risk_reservation where id = p_intent for update;
        end if;
        if rec.purpose is distinct from 'simulated_holding' and prior.intent_id is null then return false; end if;
        select chain_event_id into cost_event from cash_entry
          where intent_id = p_intent and kind = 'cost' and quantity_kind = 'simulated';
      else
        select r.fee_lamports, 'receipt:' || r.signature, r.outcome, r.payer_debit_lamports
          into native_fee, fee_source, receipt_outcome, payer_debit
        from receipt_fee_revision r where r.intent_id = p_intent and r.signature = auth.signature
          order by r.id desc limit 1;
        qkind := 'confirmed';
        cost_event := 'receipt-principal:' || auth.signature;
      end if;
      if native_fee is null or cost_event is null then return false; end if;
      if rec.id is null and prior.intent_id is null then return false; end if;
      if qkind='confirmed' then
        if payer_debit is null then return false; end if;
        if payer_debit <> native_fee + (case when receipt_outcome='failed' then 0 else auth.max_spend::numeric end) then
          -- Rent, tips, refunds or a pre-funded WSOL account need a separate cash explanation.
          -- Never assume they are zero or under-reserve an observed larger debit.
          update risk_control set mode='signing_halt' where id=1;
          update risk_reservation set amount=greatest(amount, payer_debit * ref.out_amount::numeric / 1000000000000000)
            where id=p_intent;
          return false;
        end if;
      end if;
      -- auth.max_spend is the decoded, signed ExactIn lamport amount. The valuation is the
      -- bound sizing reference, explicitly USDC-equivalent, not a new USD execution price.
      principal := auth.max_spend::numeric * ref.out_amount::numeric / 1000000000000000;
      if receipt_outcome = 'failed' then principal := 0; end if;
      fee_usd := native_fee * ref.out_amount::numeric / 1000000000000000;
      total := principal + fee_usd;
      allocation := coalesce(prior.allocation_usd,
        (select p.allocation_usd from receipt_fee_poll p where p.intent_id=p_intent), rec.amount::numeric);
      fee_event := 'entry-network:' || auth.signature;
      if prior.intent_id is not null and prior.debit_usd = total and prior.fee_source = fee_source then return true; end if;
      insert into cash_entry(run_id,intent_id,chain_event_id,kind,amount,note,quantity_kind,recorded_at,
                             valuation_reference_id,valuation_asset)
      values(p_intent,p_intent,cost_event,'cost',principal,'signed ExactIn principal',qkind,now(),ref.id,'USDC-equivalent')
      on conflict(chain_event_id,kind) where chain_event_id is not null do update
        set amount=excluded.amount, note=excluded.note, valuation_reference_id=excluded.valuation_reference_id,
            valuation_asset=excluded.valuation_asset;
      insert into cash_entry(run_id,intent_id,chain_event_id,kind,amount,note,quantity_kind,recorded_at,
                             valuation_reference_id,valuation_asset)
      values(p_intent,p_intent,fee_event,'fee',fee_usd,fee_source,qkind,now(),ref.id,'USDC-equivalent')
      on conflict(chain_event_id,kind) where chain_event_id is not null do update set amount=excluded.amount, note=excluded.note;
      if rec.id is not null then
        update risk_reservation set amount=total where id=p_intent;
      elsif prior.intent_id is not null and total <> prior.debit_usd then
        -- Closed holdings no longer have a reservation; retain the correction in committed cash.
        insert into risk_reservation_audit(reservation_id,mint,purpose,amount,execution_domain,cluster,account,transition,detail)
        select reservation_id,mint,purpose,total-prior.debit_usd,execution_domain,cluster,account,'entry_cost_correction',fee_source
        from risk_reservation_audit where reservation_id=p_intent and transition='settled_exit' order by id desc limit 1;
      end if;
      insert into entry_cash_settlement(intent_id,reference_id,native_spend_lamports,allocation_usd,
        principal_usd,fee_usd,debit_usd,released_usd,fee_source,quantity_kind)
      values(p_intent,ref.id,auth.max_spend,allocation,principal,fee_usd,total,allocation-total,fee_source,qkind)
      on conflict(intent_id) do update set fee_usd=excluded.fee_usd,debit_usd=excluded.debit_usd,
        released_usd=excluded.released_usd,fee_source=excluded.fee_source,updated_at=clock_timestamp();
      if total > allocation then update risk_control set mode='signing_halt' where id=1; end if;
      return true;
    end $$;
  `);
  await client.query(`
    create or replace function record_receipt_fee(
      p_intent text,p_token text,p_signature text,p_hash text,p_wallet text,p_state text,
      p_fee numeric,p_slot bigint,p_provider text,p_evidence text,p_payer_debit numeric default null
    ) returns boolean language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
    declare auth risk_authorization%rowtype; poll receipt_fee_poll%rowtype; previous receipt_fee_revision%rowtype;
      revision_id bigint;
    begin
      if session_user <> 'fomo_receipt' then raise exception 'receipt collector required' using errcode='42501'; end if;
      select * into poll from receipt_fee_poll where intent_id=p_intent for update;
      if not found or p_token is null or poll.claim_token is distinct from p_token
         or poll.leased_until is null or poll.leased_until <= clock_timestamp() then return false; end if;
      select * into auth from risk_authorization where intent_id=p_intent for update;
      if not found or auth.consumed_at is null or auth.signature is distinct from p_signature
         or auth.wallet is distinct from p_wallet or auth.tx_hash is distinct from p_hash
         or exists(select 1 from simulated_quote where intent_id=p_intent) then
        raise exception 'receipt identity mismatch' using errcode='42501';
      end if;
      if p_state not in ('confirmed','failed','missing','provider_error','invalid') then raise exception 'receipt state'; end if;
      update receipt_fee_poll set leased_until=null,claim_token=null,checked_at=clock_timestamp(),
        next_poll_at=clock_timestamp()+case when p_state in ('confirmed','failed') then interval '1 day' else interval '30 seconds' end,
        last_state=p_state,last_reason=p_evidence where intent_id=p_intent;
      if p_state not in ('confirmed','failed') then return true; end if;
      if p_fee is null or p_fee < 0 or p_fee <> trunc(p_fee) or p_fee > 9007199254740991
         or p_slot is null or p_slot < 0 or p_provider !~ '^[a-zA-Z0-9_-]{1,64}$'
         or p_evidence !~ '^[0-9a-f]{64}$' then raise exception 'receipt fee invalid'; end if;
      select * into previous from receipt_fee_revision where signature=p_signature order by id desc limit 1;
      if found and (previous.intent_id<>p_intent or previous.outcome<>p_state or previous.slot<>p_slot) then
        raise exception 'conflicting finalized receipt' using errcode='42501';
      end if;
      if p_payer_debit is not null and (p_payer_debit <> trunc(p_payer_debit) or abs(p_payer_debit)>9007199254740991) then
        raise exception 'payer debit invalid';
      end if;
      insert into receipt_fee_revision(intent_id,signature,wallet,tx_hash,outcome,fee_lamports,slot,provider,evidence_hash,payer_debit_lamports)
      values(p_intent,p_signature,p_wallet,p_hash,p_state,p_fee,p_slot,p_provider,p_evidence,p_payer_debit) on conflict do nothing
        returning id into revision_id;
      if revision_id is null then
        select id into revision_id from receipt_fee_revision where signature=p_signature and evidence_hash=p_evidence;
        if revision_id < previous.id then return false; end if;
      end if;
      -- Do not infer or replay a fill. This collector writes fees only.
      insert into execution_receipt(chain_event_id,intent_id,outcome,confirmed_out,fee,recorded_at)
      values(p_signature,p_intent,p_state,null,p_fee,now())
      on conflict(chain_event_id) do update set fee=excluded.fee
        where execution_receipt.intent_id=excluded.intent_id and execution_receipt.outcome=excluded.outcome;
      insert into fee_component(id,intent_id,profile,asset,raw_amount,payer,source,embedded,authoritative,booked)
      values('fee:'||p_intent||':network:booked',p_intent,'jupiter_direct','SOL',p_fee,p_wallet,
        'execution_receipt:'||p_signature,false,true,true)
      on conflict(id) do update set raw_amount=excluded.raw_amount,source=excluded.source,payer=excluded.payer;
      perform reconcile_entry_cash(p_intent);
      return true;
    end $$;
  `);
  await client.query(`
    create or replace function record_modeled_entry_fee(p_intent text,p_lamports numeric,p_provider text)
    returns boolean language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
    declare q simulated_quote%rowtype; prior modeled_entry_fee%rowtype;
    begin
      if is_execution_worker(session_user::text) then raise exception 'quote service required' using errcode='42501'; end if;
      select * into q from simulated_quote where intent_id=p_intent;
      if not found or q.provider is distinct from p_provider or p_lamports is null
        or p_lamports < 0 or p_lamports <> trunc(p_lamports) or p_lamports > 9007199254740991 then return false; end if;
      select * into prior from modeled_entry_fee where intent_id=p_intent;
      if found and prior.fee_lamports<>p_lamports then raise exception 'modeled fee already frozen'; end if;
      insert into modeled_entry_fee(intent_id,fee_lamports,quote_id,provider)
      values(p_intent,p_lamports,q.id,p_provider) on conflict do nothing;
      insert into fee_component(id,intent_id,profile,asset,raw_amount,payer,source,embedded,authoritative,booked)
      values('fee:'||p_intent||':network:modeled',p_intent,'jupiter_direct','SOL',p_lamports,q.account,
        'modeled:'||q.id,false,false,true) on conflict do nothing;
      return reconcile_entry_cash(p_intent);
    end $$;
    -- Applying an old receipt must never put native lamports into the USD cash ledger.
    create or replace function apply_execution_receipt(p_event text) returns boolean
    language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
    declare rec execution_receipt%rowtype;
    begin
      select * into rec from execution_receipt where chain_event_id=p_event;
      if not found or rec.outcome='ambiguous' then return false; end if;
      if rec.outcome='confirmed' and rec.confirmed_out is not null then
        insert into cash_entry(run_id,intent_id,chain_event_id,kind,amount,note,quantity_kind,recorded_at)
        values(rec.intent_id,rec.intent_id,rec.chain_event_id,'fill',rec.confirmed_out,'quantity=confirmed','confirmed',now())
        on conflict(chain_event_id,kind) where chain_event_id is not null do nothing;
      end if;
      perform book_receipt_network_fee(p_event);
      perform reconcile_entry_cash(rec.intent_id);
      return true;
    end $$;
    revoke all on function claim_receipt_fees(integer),
      record_receipt_fee(text,text,text,text,text,text,numeric,bigint,text,text,numeric),
      reconcile_entry_cash(text),record_modeled_entry_fee(text,numeric,text),apply_execution_receipt(text) from public;
  `);
}
