import WalletExperience from '@/components/WalletExperience';
import WalletOperationsExperience from '@/components/WalletOperationsExperience';
import WalletCryptoDepositExperience from '@/components/WalletCryptoDepositExperience';

export default function WalletPage(){
	return <div data-section="wallet"><WalletExperience/><WalletCryptoDepositExperience/><WalletOperationsExperience/></div>;
}
