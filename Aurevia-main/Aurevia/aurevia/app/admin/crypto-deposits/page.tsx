import {redirect} from 'next/navigation';
import AdminNav from '@/components/AdminNav';
import AdminCryptoDepositPanel from '@/components/AdminCryptoDepositPanel';
import {requireAdmin} from '@/lib/auth';

export const dynamic='force-dynamic';

export default async function AdminCryptoDepositsPage(){
	try{await requireAdmin()}catch{redirect('/admin/login')}
	return <div data-section="admin-crypto-deposits"><AdminNav/><AdminCryptoDepositPanel/></div>;
}
