import {getServerSession} from 'next-auth';
import {redirect} from 'next/navigation';
import {authOptions} from '@/lib/auth-options';

export default async function AdminReviewsPage(){
	const session=await getServerSession(authOptions);
	if(!session?.user?.id)redirect('/admin/login');
	if(session.user.role==='ADMIN')redirect('/admin');
	if(session.user.role!=='REVIEWER')redirect('/dashboard');
	return <main className="admin-scope min-h-screen p-8">
		<section className="mx-auto max-w-2xl rounded-xl border border-white/10 p-8">
			<p className="text-xs font-bold uppercase tracking-[0.2em] text-amber-300">Aurevia · Financial controls</p>
			<h1 className="mt-3 text-2xl font-bold">Review access</h1>
			<p className="mt-3 text-sm text-slate-300">This account can review financial operations only. Administrator control-center access is not available.</p>
		</section>
	</main>;
}
