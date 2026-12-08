'use client';

import {useEffect,useMemo,useState} from 'react';
import Link from 'next/link';
import {ArrowRight,Radio,WalletCards} from 'lucide-react';
import {useDisplayCurrency} from '@/lib/display-currency-context';
import {calculateInvestmentDisplay} from '@/lib/investment-display';

type InvestmentProgress={
	id:string;
	title:string;
	accountMode:'DEMO'|'REAL';
	amount:string;
	status:string;
	activatedAt:string|null;
	maturesAt:string|null;
	durationDays:number;
	displayTargetPayout:string|null;
	simulatedPayout?:string|null;
};

function remainingText(seconds:number){
	const days=Math.floor(seconds/86_400);
	const hours=Math.floor(seconds%86_400/3_600);
	const minutes=Math.floor(seconds%3_600/60);
	const remainingSeconds=seconds%60;
	if(days)return `${days}d ${hours}h remaining`;
	if(hours)return `${hours}h ${minutes}m remaining`;
	if(minutes)return `${minutes}m ${remainingSeconds}s remaining`;
	return `${remainingSeconds}s remaining`;
}

export function InvestmentProgressCard({investment,onMaturity}:{investment:InvestmentProgress;onMaturity?:()=>void}){
	const {formatUsd:formatDisplayUsd}=useDisplayCurrency();
	const active=investment.status==='ACTIVE';
	const start=investment.activatedAt?new Date(investment.activatedAt).getTime():Number.NaN;
	const end=investment.maturesAt?new Date(investment.maturesAt).getTime():Number.NaN;
	const principal=Number(investment.amount);
	const targetPayout=Number(investment.displayTargetPayout);
	const [now,setNow]=useState(()=>Date.now());

	useEffect(()=>{
		if(!active||!Number.isFinite(end))return;
		const timer=window.setInterval(()=>{
			const current=Date.now();
			setNow(current);
			if(current>=end)window.clearInterval(timer);
		},1000);
		return()=>window.clearInterval(timer);
	},[active,end]);

	useEffect(()=>{
		if(!active||!onMaturity||!Number.isFinite(end)||now<end)return;
		onMaturity();
		const timer=window.setInterval(onMaturity,5000);
		return()=>window.clearInterval(timer);
	},[active,end,now,onMaturity]);

	const display=useMemo(()=>calculateInvestmentDisplay({principal,targetPayout,activatedAt:start,maturesAt:end,now}),[principal,targetPayout,start,end,now]);
	const earningsPerDay=investment.durationDays>0?(targetPayout-principal)/investment.durationDays:0;
	const targetEarnings=targetPayout-principal;
	const targetReturnPercent=principal>0?targetEarnings/principal*100:0;

	return <article className="investment-live-card">
		<header className="investment-live-heading">
			<div><span className="investment-live-kicker">{investment.accountMode} · {investment.accountMode==='REAL'?'LEDGER':'PRACTICE'}</span><h3>{investment.title}</h3></div>
			<span className="investment-live-badge"><Radio size={12}/>{display.matured?'Maturity reached':'Estimate in progress'}</span>
		</header>
		<div className="investment-live-metrics">
			<div><span>Principal</span><b>{formatDisplayUsd(investment.amount)}</b></div>
			<div><span>Estimated earnings so far</span><b>{formatDisplayUsd(display.earnings.toFixed(2))}</b></div>
			<div><span>Estimated daily return</span><b>{formatDisplayUsd(earningsPerDay.toFixed(2))}</b></div>
			<div><span>Target return at maturity</span><b>{formatDisplayUsd(targetEarnings.toFixed(2))} ({targetReturnPercent.toFixed(2)}%)</b></div>
			<div><span>Illustrative maturity payout</span><b>{formatDisplayUsd(investment.displayTargetPayout||investment.amount)}</b></div>
		</div>
		<div className="investment-live-progress" role="progressbar" aria-label={`${investment.title} maturity progress`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(display.progress*100)}>
			<span style={{width:`${display.progress*100}%`}}/>
		</div>
		<div className="investment-live-footer">
			<span>{display.matured?'Maturity reached · internal posting processing':remainingText(display.secondsRemaining)}</span>
			<span>{(display.progress*100).toFixed(1)}% elapsed</span>
		</div>
		<p className="investment-live-disclosure">{investment.accountMode==='REAL'
			?'S2 internal, display-only estimate from recorded terms—not external investment performance. At completion, any returned principal is credited to your wallet; S2 earnings are not withdrawable as cash.'
			:'S2 internal, display-only estimate from recorded terms—not external investment performance. The modeled payout is credited to your virtual DEMO wallet only after internal processing at expiry.'}</p>
	</article>;
}

export function InvestmentCompletionCard({investment}:{investment:InvestmentProgress}){
	const {formatUsd:formatDisplayUsd}=useDisplayCurrency();
	const settled=investment.status==='SETTLED';
	return <div className={`investment-completion-card ${settled?'is-settled':''}`}>
		<div><b>{settled?'Investment completed':'Investment period complete'}</b><p>{settled
			?investment.accountMode==='REAL'
				?'Any returned principal has been credited to your internal REAL wallet. Modeled earnings remain S2 P&L and are not withdrawable cash or external investment proceeds.'
				:`The server credited the S2 modeled payout of ${formatDisplayUsd(investment.simulatedPayout||investment.amount)} to your virtual DEMO wallet at expiry. It is S2 practice value, not external investment proceeds.`
			:'The investment period is complete and internal processing is pending. No principal return is available in your balance until posting is recorded.'}</p></div>
		{settled&&<div className="investment-completion-actions">{investment.accountMode==='REAL'&&<Link href="/wallet?action=WITHDRAWAL"><WalletCards size={13}/>Request withdrawal</Link>}<Link href="/wallet"><WalletCards size={13}/>View wallet</Link><Link href="/investments">Browse investments <ArrowRight size={13}/></Link></div>}
	</div>;
}
