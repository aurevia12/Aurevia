import {getServerSession} from 'next-auth';
import {redirect} from 'next/navigation';
import {authOptions} from '@/lib/auth-options';
import FinancialReviewQueue from '@/components/FinancialReviewQueue';

export default async function AdminReviewsPage(){
	const session=await getServerSession(authOptions);
	if(!session?.user?.id)redirect('/admin/login');
	if(session.user.role==='ADMIN')redirect('/admin');
	if(session.user.role!=='REVIEWER')redirect('/dashboard');
	return <FinancialReviewQueue/>;
}
