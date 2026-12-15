-- Apply once on the billing database, never on the Agent DB. Use a separate database for test.
BEGIN;
CREATE SCHEMA nl_pay;
REVOKE ALL ON SCHEMA nl_pay FROM PUBLIC;
-- Bind this database to one environment. Supply -v mode=test or -v mode=prod via psql.
CREATE TABLE nl_pay.environment(mode text PRIMARY KEY CHECK(mode IN ('test','prod')));
INSERT INTO nl_pay.environment VALUES (:'mode');
CREATE TABLE nl_pay.orders(
 ref text PRIMARY KEY, mode text NOT NULL REFERENCES nl_pay.environment(mode),
 agent integer NOT NULL, uid integer NOT NULL REFERENCES public.users(id),
 usd numeric(12,2) NOT NULL CHECK(usd>=10), cny numeric(10,2) NOT NULL CHECK(cny>0),
 session text UNIQUE NOT NULL, state text NOT NULL DEFAULT 'pending',
 payment text UNIQUE, remote_order text UNIQUE, gross numeric(12,2), refunded numeric(12,2) NOT NULL DEFAULT 0,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE nl_pay.events(
 kind text NOT NULL, eid text NOT NULL, ref text REFERENCES nl_pay.orders,
 amount numeric(12,2), received_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(kind,eid)
);
CREATE FUNCTION nl_pay.reserve(r text,m text,a integer,u integer,d numeric,c numeric,s text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF r !~ '^NL[0-9a-f]{30}$' OR NOT EXISTS(SELECT FROM public.users WHERE id=u AND NOT is_admin AND NOT is_agent)
 THEN RAISE EXCEPTION 'invalid top-up'; END IF;
 INSERT INTO nl_pay.orders(ref,mode,agent,uid,usd,cny,session) VALUES(r,m,a,u,d,c,s);
 RETURN true;
END $$;
CREATE FUNCTION nl_pay.lookup(r text,m text,a integer,u integer)
RETURNS TABLE(status text,amount_usd text) LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT state,usd::text FROM nl_pay.orders WHERE ref=r AND mode=m AND agent=a AND uid=u
$$;
CREATE FUNCTION nl_pay.apply_event(k text,e text,m text,r text,p text,o text,d numeric,g numeric)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE t nl_pay.orders%ROWTYPE; who integer; parent integer; after_balance numeric;
 seen integer[] := '{}'; admin boolean;
BEGIN
 IF k='checkout.expired' THEN
   SELECT * INTO t FROM nl_pay.orders WHERE mode=m AND session=e FOR UPDATE;
 ELSE
   SELECT * INTO t FROM nl_pay.orders WHERE mode=m AND ref=r FOR UPDATE;
 END IF;
 IF NOT FOUND THEN RETURN 'unknown'; END IF;
 IF EXISTS(SELECT FROM nl_pay.events WHERE kind=k AND eid=e AND ref=t.ref) THEN RETURN 'duplicate'; END IF;
 IF k='order.completed' THEN
   IF t.payment IS NOT NULL OR p IS DISTINCT FROM e OR d IS DISTINCT FROM t.usd OR g IS NULL OR g<d OR o IS NULL
   THEN RAISE EXCEPTION 'payment mismatch'; END IF;
   UPDATE nl_pay.orders SET state='paid',payment=p,remote_order=o,gross=g,updated_at=now() WHERE ref=t.ref;
   who:=t.uid;
   LOOP
     IF who=ANY(seen) THEN RAISE EXCEPTION 'account cycle'; END IF;
     seen:=array_append(seen,who);
     SELECT agent_id,is_admin INTO STRICT parent,admin FROM public.users WHERE id=who FOR UPDATE;
     IF admin AND who=t.uid THEN RAISE EXCEPTION 'invalid account'; END IF;
     EXIT WHEN admin;
     UPDATE public.users SET balance=balance+t.cny,total_recharge=coalesce(total_recharge,0)+t.cny,
       month_recharge=coalesce(month_recharge,0)+t.cny,updated_at=now()
       WHERE id=who RETURNING balance INTO after_balance;
     INSERT INTO public.transactions(transaction_no,user_id,agent_id,order_no,amount,balance,type,status,remark,
       payment_channel,payment_asset,external_transaction_id,created_at,updated_at)
     VALUES('WP'||substr(md5(t.ref||':'||who),1,30),who,coalesce(parent,who),t.ref,t.cny,after_balance,
       CASE WHEN who=t.uid THEN 'cash_recharge' ELSE 'sub_recharge' END,'completed',
       'NexaLayer Credits Top-up · Waffo Pancake · USD '||t.usd,'waffo_pancake','USD',p,now(),now());
     EXIT WHEN parent IS NULL;
     who:=parent;
   END LOOP;
 ELSIF k='checkout.expired' THEN
   UPDATE nl_pay.orders SET state='expired',updated_at=now() WHERE ref=t.ref AND state='pending';
 ELSIF k IN ('refund.failed','refund.succeeded') THEN
   IF t.payment IS NULL OR p IS DISTINCT FROM t.payment OR o IS DISTINCT FROM t.remote_order
   THEN RAISE EXCEPTION 'unmatched refund'; END IF;
   -- Gross refunds may include tax and already-spent credits. Reconcile before a manual reversal.
   IF k='refund.succeeded' THEN
     IF d IS NULL OR d<=0 OR t.refunded+d>t.gross THEN RAISE EXCEPTION 'invalid refund'; END IF;
     UPDATE nl_pay.orders SET state='refund_review',refunded=refunded+d,updated_at=now() WHERE ref=t.ref;
   END IF;
 ELSE RAISE EXCEPTION 'unsupported event'; END IF;
 INSERT INTO nl_pay.events(kind,eid,ref,amount) VALUES(k,e,t.ref,d);
 RETURN 'recorded';
END $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA nl_pay FROM PUBLIC;
COMMIT;
