import {redirect} from 'next/navigation';
import AdminNav from '@/components/AdminNav';
import AdminWalletOperationsPanel from '@/components/AdminWalletOperationsPanel';
import {requireAdmin} from '@/lib/auth';

export const dynamic='force-dynamic';

export default async function AdminWalletPage(){
	try{await requireAdmin()}catch{redirect('/admin/login')}
	return <div data-section="admin-wallet"><AdminNav/><AdminWalletOperationsPanel/></div>;
}
